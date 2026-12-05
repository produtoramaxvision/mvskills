import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  fetchExternalText as ghFetchExternal,
  fetchText as ghFetchText,
  fileHistory as ghFileHistory,
  repoInfo as ghRepoInfo,
} from "./github.js";
import {
  assertNoLinks,
  redactIds,
  insideDir,
  safeRelPath,
  safeSegment,
  unsafeName,
  unsafeSlug,
  validOwner,
  validRepoName,
} from "./paths.js";
import { normalize, scanFileName, scanText } from "./scan.js";
import type { FlagCode } from "./scan.js";

type ManifestCommon = {
  pathSlug: string;
  name: string;
  description: string;
  topics: string[];
  license: string;
  files: Record<string, string>;
  flags: FlagCode[];
  normalized: boolean;
  status?: "missing" | "stale";
  failure?: string;
};

export type GithubSource = { repo: string; commit: string; path: string; file: string };
/** A snapshot of a page off GitHub. `fetchedAt` is an ISO 8601 UTC timestamp. */
export type ExternalSource = { url: string; fetchedAt: string };

/**
 * One manifest record. `upstream` tells how the text was obtained when it is not the plain
 * "pinned at a commit of the branch head" case: "removed" = the author deleted the file, the copy
 * is pinned at the parent of the deleting commit (`removedIn`; `movedFrom` when the file had been
 * renamed first and was deleted at its new path); "moved" = the author renamed the
 * file, `source.path`/`source.file` are the new location and `movedFrom` the registry's path;
 * "external" = a snapshot of a URL
 * off GitHub (no commit).
 */
export type ManifestEntry = ManifestCommon &
  (
    | { upstream?: undefined; removedIn?: undefined; movedFrom?: undefined; source: GithubSource }
    | { upstream: "removed"; removedIn: string; movedFrom?: string; source: GithubSource }
    | { upstream: "moved"; movedFrom: string; removedIn?: undefined; source: GithubSource }
    | { upstream: "external"; removedIn?: undefined; movedFrom?: undefined; source: ExternalSource }
  );

/** The revision a record is pinned to: the commit, or the snapshot URL. */
export const revisionOf = (r: ManifestEntry): string => (r.upstream === "external" ? r.source.url : r.source.commit);

/** Source host for an external record; the repo for a GitHub one. */
export const originOf = (r: ManifestEntry): string =>
  r.upstream === "external" ? new URL(r.source.url).host : r.source.repo;

export type SyncReport = {
  added: string[];
  changed: string[];
  removed: string[];
  flagged: string[];
  missing: string[];
  stale: string[];
  rejected: string[];
};

type RepoInfo = {
  commit: string;
  license: string;
  licenseFiles: Record<string, string>;
  licenseError?: string;
  /** GitHub's canonical `owner/repo` spelling. */
  fullName?: string;
};

export type SyncOptions = {
  root: string;
  registryUrl: string;
  fetchText(url: string): Promise<string | null>;
  repoInfo(repo: string, branch: string): Promise<RepoInfo | null>;
  /**
   * Last commit reachable from `head` that touched `filePath`, its first parent, and the new path
   * when that commit renamed the file. Null when the path has no history. Without it, a skill whose file was deleted upstream stays `missing`.
   */
  fileHistory?(
    repo: string,
    head: string,
    filePath: string,
  ): Promise<{ lastTouch: string; parent: string | null; movedTo?: string | null } | null>;
  /** Hosts allowed for external snapshots. Defaults to `upstream/external-hosts.json` (none if absent). */
  externalHosts?: string[];
  /** Fetch an off-GitHub https URL: same host redirects only, 1 MiB cap, text/markdown or text/plain. */
  fetchExternal?(url: string): Promise<string | null>;
  now?: () => Date;
  /** Allow a registry that drops more than 10% of the current manifest's records. */
  allowMassRemoval?: boolean;
  today: string;
};

/** A registry that would remove more than this share of the manifest is refused. */
const MASS_REMOVAL_LIMIT = 0.1;

const RAW = "https://raw.githubusercontent.com";
const CONCURRENCY = 8;
const MAX_EXTERNAL_BYTES = 1024 * 1024;
const RAW_URL = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+\.md)$/i;
const BLOB_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+\.md)$/i;

type Entry = {
  pathSlug: string;
  name: string;
  description: string;
  topics: string[];
  files: string[];
  rawUrl: string;
  githubUrl: string;
  fallbackRepo: string;
};

type Source = { repo: string; branch: string; dir: string; file: string };

type InfoResult = { info: RepoInfo | null; error?: string };

type Outcome = {
  record: ManifestEntry;
  repo: string;
  info: RepoInfo | null;
  fresh: boolean;
  infra: boolean;
};

const sha256 = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The swap failed and the old files could not be put back; they are left at `where`. */
class SwapLostError extends Error {
  constructor(
    public where: string,
    detail: string,
  ) {
    super(`swap failed and restore failed (${detail}); old files left in ${where}`);
  }
}

const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
/** rename with a few retries on the transient Windows errors. */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (err) {
      if (attempt >= 3 || !RETRY_CODES.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

/** Validate one registry entry. Returns the entry or the reason it is rejected. */
function parseEntry(raw: unknown): { entry: Entry } | { slug: string; reason: string } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const slug = typeof r.pathSlug === "string" ? r.pathSlug : "(no pathSlug)";
  if (typeof r.pathSlug !== "string" || unsafeSlug(r.pathSlug)) return { slug, reason: "unsafe pathSlug" };
  if (typeof r.name !== "string") return { slug, reason: "malformed entry" };
  const files = r.files === undefined ? [] : r.files;
  const topics = r.topics === undefined ? [] : r.topics;
  if (!isStrings(files) || !isStrings(topics)) return { slug, reason: "malformed entry" };
  const extras = [...new Set(files)].filter((f) => f !== "SKILL.md");
  for (const f of extras) {
    if (unsafeName(f)) return { slug, reason: `unsafe file name ${JSON.stringify(f)}` };
  }
  // Case-insensitive uniqueness (SKILL.md is stored too) and no file that is also a directory.
  const seen = new Set<string>(["skill.md"]);
  for (const f of extras) {
    const key = f.toLowerCase();
    if (seen.has(key)) return { slug, reason: `file name collision ${JSON.stringify(f)}` };
    seen.add(key);
  }
  for (const key of seen) {
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join("/"))) {
        return { slug, reason: `file and directory share the name ${JSON.stringify(parts.slice(0, i).join("/"))}` };
      }
    }
  }
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  return {
    entry: {
      pathSlug: r.pathSlug,
      name: r.name,
      description: str(r.description),
      topics,
      files: extras,
      rawUrl: str(r.rawUrl),
      githubUrl: str(r.githubUrl),
      fallbackRepo: str(r.user) !== "" && str(r.repo) !== "" ? `${str(r.user)}/${str(r.repo)}` : "",
    },
  };
}

function matchSource(url: string, re: RegExp): Source | null {
  const m = re.exec(url);
  if (m === null) return null;
  const [owner = "", repo = "", branch = "", rest = ""] = m.slice(1);
  if (!validOwner(owner) || !validRepoName(repo) || !safeSegment(branch) || !safeRelPath(rest)) return null;
  const cut = rest.lastIndexOf("/");
  return { repo: `${owner}/${repo}`, branch, dir: cut < 0 ? "" : rest.slice(0, cut), file: rest.slice(cut + 1) };
}

/** https URL whose host is exactly (case-insensitive, no trailing dot) in the allowlist; no credentials or port. */
function externalUrl(raw: string, hosts: ReadonlySet<string>): string | { reason: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { reason: `source is not a URL (rawUrl ${raw || "(none)"})` };
  }
  if (u.protocol !== "https:") return { reason: `external source must use https: ${raw}` };
  if (u.username !== "" || u.password !== "" || u.port !== "") {
    return { reason: `external source host is not allowed (credentials or port): ${raw}` };
  }
  if (!hosts.has(u.hostname.toLowerCase())) {
    return { reason: `external host ${u.hostname} is not in upstream/external-hosts.json; no request made` };
  }
  return u.href;
}

/** Validate the allowlist: lower-case host names, no trailing dot, no wildcard, no IP literal. */
function parseHosts(value: unknown): Set<string> {
  if (!isStrings(value)) throw new Error("upstream/external-hosts.json must be an array of host names");
  for (const h of value) {
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(h) || /^[\d.]+$/.test(h)) {
      throw new Error(`upstream/external-hosts.json: ${JSON.stringify(h)} is not a lower-case host name`);
    }
  }
  return new Set(value);
}

/**
 * A rawUrl on raw.githubusercontent.com is used as is (and fails with the reason when it does not
 * validate). Any other rawUrl falls back to the githubUrl blob URL; without one, an https rawUrl
 * on another host is an external snapshot.
 */
function parseSource(entry: Entry, hosts: ReadonlySet<string>): { src: Source } | { external: string } | { reason: string } {
  if (entry.rawUrl.startsWith("https://raw.githubusercontent.com/")) {
    const src = matchSource(entry.rawUrl, RAW_URL);
    return src === null
      ? { reason: `rawUrl is not a valid .md file URL (owner, repo, branch and path must be safe): ${entry.rawUrl}` }
      : { src };
  }
  const blob = matchSource(entry.githubUrl, BLOB_URL);
  if (blob !== null) return { src: blob };
  if (entry.rawUrl === "") {
    return { reason: `source is not a GitHub .md file URL (rawUrl (none), githubUrl ${entry.githubUrl || "(none)"})` };
  }
  const ext = externalUrl(entry.rawUrl, hosts);
  return typeof ext === "string" ? { external: ext } : ext;
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Write to a temp file in the same directory, then rename over the target. */
async function writeAtomic(root: string, parts: string[], text: string): Promise<void> {
  await assertNoLinks(root, parts);
  const file = path.join(root, ...parts);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, file);
}

/** lstat-guarded recursive delete: refuses a symlink or junction at the target or above it. */
async function safeRm(root: string, parts: string[]): Promise<void> {
  await assertNoLinks(root, parts);
  await rm(path.join(root, ...parts), { recursive: true, force: true });
}

const exists = (p: string): Promise<boolean> => lstat(p).then(() => true, () => false);

function diffSummary(prev: Record<string, string>, next: Record<string, string>): string {
  const added = Object.keys(next).filter((f) => !(f in prev));
  const removed = Object.keys(prev).filter((f) => !(f in next));
  const modified = Object.keys(next).filter((f) => f in prev && prev[f] !== next[f]);
  return `files +${added.length} -${removed.length} ~${modified.length}`;
}

export async function runSync(opts: SyncOptions): Promise<SyncReport> {
  const { root, today } = opts;
  /** First line of an error, without absolute paths or run-specific staging names. */
  const msg = (err: unknown): string => {
    const text = (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
    const rootFwd = root.replaceAll("\\", "/");
    return redactIds(
      text
        .replaceAll("\\", "/")
        .replaceAll(`${rootFwd}/`, "")
        .replaceAll(rootFwd, "")
        .replace(/\.tmp\/sync-[^/\s']+(?:\/(?:new|old)-\d+(?:\/\d+)?)?/g, ".tmp"),
    );
  };
  const catalogParts = ["runtime", "catalog"];
  const report: SyncReport = {
    added: [],
    changed: [],
    removed: [],
    flagged: [],
    missing: [],
    stale: [],
    rejected: [],
  };
  const details = new Map<string, string>();
  const recovered: string[] = [];

  // Run-level directories must be real directories.
  for (const parts of [["runtime"], catalogParts, ["runtime", "licenses"], ["upstream"], ["reports"], [".tmp"]]) {
    await assertNoLinks(root, parts);
  }

  // A malformed allowlist, or a link in the way, is fatal: nothing has been written yet.
  let externalHosts: Set<string>;
  if (opts.externalHosts === undefined) {
    await assertNoLinks(root, ["upstream", "external-hosts.json"]);
    externalHosts = parseHosts((await readJson(path.join(root, "upstream", "external-hosts.json"))) ?? []);
  } else {
    externalHosts = parseHosts(opts.externalHosts);
  }

  // 1. Registry. Unreadable -> throw.
  const registryText = await opts.fetchText(opts.registryUrl);
  if (registryText === null) throw new Error(`registry not found: ${opts.registryUrl}`);
  let fetchedEntries: unknown[];
  try {
    const parsed = JSON.parse(registryText) as { registry?: unknown };
    if (!Array.isArray(parsed.registry)) throw new Error("no registry array");
    fetchedEntries = parsed.registry;
  } catch (err) {
    throw new Error(`registry unreadable: ${msg(err)}`);
  }

  await assertNoLinks(root, ["upstream", "extra-registry.json"]);
  let extraRaw: unknown;
  try {
    extraRaw = await readJson(path.join(root, "upstream", "extra-registry.json"));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new Error(`upstream/extra-registry.json is not valid JSON: ${msg(err)}`);
  }
  let extraEntries: unknown[] = [];
  if (extraRaw !== null) {
    if (typeof extraRaw !== "object" || extraRaw === null || !("registry" in extraRaw)) {
      throw new Error("upstream/extra-registry.json must be { registry: [...] }");
    }
    const reg = (extraRaw as { registry: unknown }).registry;
    if (!Array.isArray(reg)) {
      throw new Error("upstream/extra-registry.json is not valid JSON: registry must be an array");
    }
    extraEntries = reg;
  }

  const previousRaw = await readJson(path.join(root, "runtime", "manifest.json"));
  const previous = new Map<string, ManifestEntry>(
    (Array.isArray(previousRaw) ? (previousRaw as ManifestEntry[]) : []).map((e) => [e.pathSlug, e]),
  );
  const previousByKey = new Map([...previous].map(([slug, rec]) => [slug.toLowerCase(), rec]));

  const entries: Entry[] = [];
  const registryKeys = new Set<string>();
  const fetchedSlugs = new Set<string>();
  for (const raw of fetchedEntries) {
    const parsed = parseEntry(raw);
    if ("reason" in parsed) {
      report.rejected.push(`${parsed.slug} (${parsed.reason})`);
      registryKeys.add(parsed.slug.toLowerCase());
    } else if (registryKeys.has(parsed.entry.pathSlug.toLowerCase())) {
      report.rejected.push(`${parsed.entry.pathSlug} (duplicate pathSlug)`);
    } else {
      registryKeys.add(parsed.entry.pathSlug.toLowerCase());
      fetchedSlugs.add(parsed.entry.pathSlug.toLowerCase());
      entries.push(parsed.entry);
    }
  }
  for (const raw of extraEntries) {
    const parsed = parseEntry(raw);
    if ("reason" in parsed) {
      report.rejected.push(`${parsed.slug} (${parsed.reason})`);
      registryKeys.add(parsed.slug.toLowerCase());
    } else if (fetchedSlugs.has(parsed.entry.pathSlug.toLowerCase())) {
      report.rejected.push(`${parsed.entry.pathSlug} (pathSlug in UI Skills registry)`);
      registryKeys.add(parsed.entry.pathSlug.toLowerCase());
    } else if (registryKeys.has(parsed.entry.pathSlug.toLowerCase())) {
      report.rejected.push(`${parsed.entry.pathSlug} (duplicate pathSlug)`);
    } else {
      registryKeys.add(parsed.entry.pathSlug.toLowerCase());
      entries.push(parsed.entry);
    }
  }

  // A registry that suddenly lacks a large share of the manifest is more likely a broken
  // download than a real purge: refuse before anything is written or deleted.
  const dropped = [...previous.keys()].filter((slug) => !registryKeys.has(slug.toLowerCase()));
  if (!opts.allowMassRemoval && previous.size > 0 && dropped.length > previous.size * MASS_REMOVAL_LIMIT) {
    throw new Error(
      `the registry would remove ${dropped.length} of ${previous.size} skills (more than 10%); nothing was written. ` +
        "If that is intended, run again with --allow-mass-removal.",
    );
  }

  // 2. Repo info, once per repo + branch. A throwing lookup is an infrastructure error.
  const infoCache = new Map<string, Promise<InfoResult>>();
  const infoFor = (repo: string, branch: string): Promise<InfoResult> => {
    const key = `${repo.toLowerCase()}@${branch}`;
    let p = infoCache.get(key);
    if (p === undefined) {
      p = opts.repoInfo(repo, branch).then(
        (info) => ({ info }),
        (err: unknown) => ({ info: null, error: msg(err) }),
      );
      infoCache.set(key, p);
    }
    return p;
  };
  const fetchExternal = opts.fetchExternal;
  const now = opts.now ?? ((): Date => new Date());
  const download = async (
    url: string,
    fetcher: (u: string) => Promise<string | null> = opts.fetchText,
  ): Promise<{ text: string } | { error: string; infra: boolean }> => {
    try {
      const text = await fetcher(url);
      return text === null ? { error: `not found: ${url}`, infra: false } : { text };
    } catch (err) {
      return { error: `${msg(err)}`, infra: true };
    }
  };

  const stageRoot = path.join(root, ".tmp", `sync-${process.pid}-${Date.now()}`);
  let stageCount = 0;
  const lostTrash = new Set<string>();

  /** Replace the skill directory with the staged one; restore the old one if the swap fails. */
  const swapIn = async (stage: string, slug: string, prevSlug: string | undefined): Promise<void> => {
    const targets = [...new Set([slug, prevSlug ?? slug])];
    const trash = path.join(stageRoot, `old-${stageCount++}`);
    const moved: Array<[string, string]> = [];
    try {
      for (const t of targets) {
        await assertNoLinks(root, [...catalogParts, ...t.split("/")]);
      }
      await mkdir(path.join(root, ...catalogParts, slug.split("/")[0] ?? ""), { recursive: true });
      await mkdir(trash, { recursive: true });
      for (const [i, t] of targets.entries()) {
        const from = path.join(root, ...catalogParts, ...t.split("/"));
        if (!(await exists(from))) continue;
        const to = path.join(trash, String(i));
        await rename(from, to);
        moved.push([from, to]);
      }
      await renameRetry(stage, path.join(root, ...catalogParts, ...slug.split("/")));
    } catch (err) {
      let stuck = false;
      for (const [from, to] of moved.reverse()) {
        try {
          await mkdir(path.dirname(from), { recursive: true });
          await renameRetry(to, from);
        } catch {
          stuck = true;
        }
      }
      if (stuck) {
        lostTrash.add(trash);
        throw new SwapLostError(path.relative(root, trash).replaceAll("\\", "/"), msg(err));
      }
      throw err;
    }
    await rm(trash, { recursive: true, force: true });
  };

  // 3-4. Per skill: download at the pinned commit, scan raw, normalize, hash, stage, swap in.
  const processEntry = async (entry: Entry): Promise<Outcome | null> => {
    const prev = previous.get(entry.pathSlug) ?? previousByKey.get(entry.pathSlug.toLowerCase());
    const base = {
      pathSlug: entry.pathSlug,
      name: entry.name,
      description: entry.description,
      topics: entry.topics,
    };
    const parsedSource = parseSource(entry, externalHosts);
    const src = "src" in parsedSource ? parsedSource.src : null;
    let repo = src?.repo ?? entry.fallbackRepo;
    let info: RepoInfo | null = null;

    // Had files before: keep them and the record, mark stale. Never had: missing.
    const failed = (reason: string, infra = false, lost = false): Outcome => {
      if (!lost && prev !== undefined && Object.keys(prev.files).length > 0) {
        return { record: { ...prev, status: "stale", failure: reason }, repo, info, fresh: false, infra };
      }
      return {
        record: {
          ...base,
          source: { repo, commit: "", path: src?.dir ?? "", file: src?.file ?? "" },
          license: info?.license ?? prev?.license ?? "NOASSERTION",
          files: {},
          flags: [],
          normalized: false,
          status: "missing",
          failure: reason,
        },
        repo,
        info,
        fresh: false,
        infra,
      };
    };

    /** Scan the raw texts, normalize, hash, stage and swap the skill directory in. */
    const publish = async (texts: Map<string, string>) => {
      const flags = new Set<FlagCode>();
      let normalized = false;
      const hashes: Record<string, string> = {};
      const stored = new Map<string, string>();
      for (const file of [...texts.keys()].sort(byText)) {
        const rawText = texts.get(file) ?? "";
        // Scan the raw text (scanText folds internally); store and hash the normalized text.
        for (const f of scanText(rawText)) flags.add(f);
        if (file !== "SKILL.md") for (const f of scanFileName(file)) flags.add(f);
        const n = normalize(rawText);
        if (n.changed) normalized = true;
        stored.set(file, n.text);
        hashes[file] = sha256(Buffer.from(n.text, "utf8"));
      }
      const stage = path.join(stageRoot, `new-${stageCount++}`);
      await mkdir(stage, { recursive: true });
      for (const [file, text] of stored) {
        if (!insideDir(stage, file)) throw new Error(`file escapes the skill directory: ${file}`);
        await mkdir(path.dirname(path.join(stage, file)), { recursive: true });
        await writeFile(path.join(stage, file), text, { encoding: "utf8", flag: "wx" });
      }
      await swapIn(stage, entry.pathSlug, prev?.pathSlug);
      return { hashes, flags: [...flags].sort(), normalized };
    };

    try {
      if ("external" in parsedSource) {
        const url = parsedSource.external;
        if (entry.files.length > 0) return failed("external sources with extra files are not supported");
        if (fetchExternal === undefined) return failed("no fetchExternal function was provided for external sources");
        const got = await download(url, fetchExternal);
        if ("error" in got) return failed(got.error, got.infra);
        if (Buffer.byteLength(got.text, "utf8") > MAX_EXTERNAL_BYTES) return failed(`larger than 1 MiB: ${url}`);
        const pub = await publish(new Map([["SKILL.md", got.text]]));
        // Same bytes as the last snapshot: keep its timestamp so an unchanged page makes no diff.
        const same = prev?.upstream === "external" && JSON.stringify(prev.files) === JSON.stringify(pub.hashes);
        return {
          record: {
            ...base,
            upstream: "external",
            source: { url, fetchedAt: same ? prev.source.fetchedAt : now().toISOString() },
            license: "NOASSERTION",
            files: pub.hashes,
            flags: pub.flags,
            normalized: pub.normalized,
          },
          repo,
          info: null,
          fresh: true,
          infra: false,
        };
      }
      if (src === null) return failed("reason" in parsedSource ? parsedSource.reason : "no source");
      const looked = await infoFor(src.repo, src.branch);
      info = looked.info;
      // GitHub's own spelling of the repository, so `CloudAI-X` and `cloudai-x` entries agree.
      if (info?.fullName !== undefined) repo = info.fullName;
      if (info === null) {
        return failed(
          looked.error === undefined
            ? `repository or branch not found: ${src.repo}@${src.branch}`
            : `repository lookup failed: ${looked.error}`,
          looked.error !== undefined,
        );
      }

      const relOf = (d: string): string => (d === "" ? "" : `${d}/`);
      const urlAt = (commit: string, d: string, file: string): string => `${RAW}/${src.repo}/${commit}/${relOf(d)}${file}`;
      const split = (p: string): { dir: string; file: string } => {
        const cut = p.lastIndexOf("/");
        return { dir: cut < 0 ? "" : p.slice(0, cut), file: cut < 0 ? p : p.slice(cut + 1) };
      };
      const headCommit = info.commit;
      const registryPath = `${relOf(src.dir)}${src.file}`;
      const validMd = (p: string): boolean => safeRelPath(p) && /\.md$/i.test(p);

      type Fetched = { texts: Map<string, string> } | { error: string; infra: boolean; mainMissing: boolean };
      /** The main file (stored as SKILL.md) and every extra, read at `commit` in directory `d`. */
      const fetchAll = async (commit: string, d: string, mainName: string): Promise<Fetched> => {
        const main = await download(urlAt(commit, d, mainName));
        if ("error" in main) return { error: main.error, infra: main.infra, mainMissing: !main.infra };
        const texts = new Map<string, string>([["SKILL.md", main.text]]);
        for (const file of entry.files) {
          const got = await download(urlAt(commit, d, file));
          if ("error" in got) return { error: got.error, infra: got.infra, mainMissing: false };
          texts.set(file, got.text);
        }
        return { texts };
      };

      type Meta = { commit: string; dir: string; file: string; removedIn?: string; movedFrom?: string };
      type Plan = { meta: Meta; texts: Map<string, string> };
      type History = { lastTouch: string; parent: string | null; movedTo?: string | null };
      let plan: Plan | undefined;
      const plain = await fetchAll(info.commit, src.dir, src.file);
      if ("texts" in plain) {
        plan = { meta: { commit: info.commit, dir: src.dir, file: src.file }, texts: plain.texts };
      } else if (!plain.mainMissing || opts.fileHistory === undefined) {
        return failed(plain.error, plain.infra);
      } else {
        // Gone from the branch head: follow renames, then recover the last copy from history.
        const fileHistory = opts.fileHistory;
        const lookup = async (p: string): Promise<{ h: History | null } | { err: string }> => {
          try {
            return { h: await fileHistory(src.repo, headCommit, p) };
          } catch (err) {
            return { err: msg(err) };
          }
        };
        /** Pin the parent of the commit that removed `p` (deleted or renamed it) and read the skill there. */
        const archive = async (p: string, h: History, movedFrom?: string): Promise<Plan | { error: string; infra: boolean }> => {
          if (h.parent === null) return { error: `no history before ${h.lastTouch.slice(0, 7)} for ${p}`, infra: false };
          const at = split(p);
          const atTouch = await download(urlAt(h.lastTouch, at.dir, at.file));
          if (!("error" in atTouch)) {
            return { error: `the last commit touching ${p}, ${h.lastTouch.slice(0, 7)}, still has the file: not a deletion`, infra: false };
          }
          if (atTouch.infra) return { error: atTouch.error, infra: true };
          const all = await fetchAll(h.parent, at.dir, at.file);
          if ("error" in all) return { error: `${all.error} (parent ${h.parent.slice(0, 7)} of the removing commit)`, infra: all.infra };
          return {
            meta: { commit: h.parent, dir: at.dir, file: at.file, removedIn: h.lastTouch, ...(movedFrom === undefined ? {} : { movedFrom }) },
            texts: all.texts,
          };
        };

        const first = await lookup(registryPath);
        if ("err" in first) return failed(`${plain.error} (history lookup failed: ${first.err})`, true);
        const h0 = first.h;
        if (h0 === null) return failed(`${plain.error} (no history for the file)`);

        if (h0.movedTo === undefined || h0.movedTo === null) {
          // A plain deletion.
          const a = await archive(registryPath, h0);
          if ("error" in a) return failed(`${plain.error} (${a.error})`, a.infra);
          plan = a;
        } else {
          // Renamed: follow the chain, at most 5 renames.
          let cur: string = h0.movedTo;
          let renames = 1;
          const seen = new Set([registryPath]);
          while (plan === undefined) {
            if (!validMd(cur) || seen.has(cur)) break;
            seen.add(cur);
            const at = split(cur);
            const atHead = await fetchAll(info.commit, at.dir, at.file);
            if ("texts" in atHead) {
              plan = { meta: { commit: info.commit, dir: at.dir, file: at.file, movedFrom: registryPath }, texts: atHead.texts };
              break;
            }
            if (atHead.infra) return failed(atHead.error, true);
            if (!atHead.mainMissing) break; // the file is there but an extra stayed behind
            const l = await lookup(cur);
            if ("err" in l) return failed(`history lookup failed: ${l.err}`, true);
            if (l.h === null) break;
            if (l.h.movedTo !== undefined && l.h.movedTo !== null) {
              if (++renames > 5) break;
              cur = l.h.movedTo;
              continue;
            }
            const a = await archive(cur, l.h, registryPath);
            if ("error" in a) {
              if (a.infra) return failed(a.error, true);
              break;
            }
            plan = a;
          }
          if (plan === undefined) {
            // The chain does not end in a usable file: keep the last copy at the registry's path.
            const a = await archive(registryPath, h0);
            if ("error" in a) return failed(`${plain.error} (${a.error})`, a.infra);
            plan = a;
          }
        }
      }

      const pub = await publish(plan.texts);
      const licenseKept = info.licenseError !== undefined && prev !== undefined;
      const common = {
        ...base,
        license: licenseKept ? prev.license : info.license,
        files: pub.hashes,
        flags: pub.flags,
        normalized: pub.normalized,
      };
      const { meta } = plan;
      const source = { repo, commit: meta.commit, path: meta.dir, file: meta.file };
      return {
        record:
          meta.removedIn !== undefined
            ? {
                ...common,
                upstream: "removed",
                removedIn: meta.removedIn,
                ...(meta.movedFrom === undefined ? {} : { movedFrom: meta.movedFrom }),
                source,
              }
            : meta.movedFrom !== undefined
              ? { ...common, upstream: "moved", movedFrom: meta.movedFrom, source }
              : { ...common, source },
        repo,
        info,
        fresh: true,
        infra: false,
      };
    } catch (err) {
      if (err instanceof SwapLostError) return failed(err.message, false, true);
      return failed(`error: ${msg(err)}`);
    }
  };

  const outcomes: Array<Outcome | null> = new Array<Outcome | null>(entries.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, entries.length) }, async () => {
      while (next < entries.length) {
        const i = next++;
        const entry = entries[i];
        if (entry !== undefined) outcomes[i] = await processEntry(entry);
      }
    }),
  );
  // Trash that could not be restored is the only copy of the old files: keep it.
  // Staging lives under `.tmp/`; when that path is a file, mkdir never creates stageRoot and rm would throw ENOTDIR.
  const rmStage = async (target: string): Promise<void> => {
    try {
      await rm(target, { recursive: true, force: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR" || code === "ENOENT") return;
      throw err;
    }
  };
  if (lostTrash.size === 0) {
    await rmStage(stageRoot);
  } else {
    for (const name of await readdir(stageRoot).catch(() => [] as string[])) {
      if (!lostTrash.has(path.join(stageRoot, name))) await rmStage(path.join(stageRoot, name));
    }
  }

  // Nothing worked and something broke on the way (gh missing, network down): fail the run.
  const done = outcomes.filter((o): o is Outcome => o !== null);
  const infra = done.find((o) => o.infra);
  if (entries.length > 0 && !done.some((o) => o.fresh) && infra !== undefined) {
    throw new Error(`no skill could be synced: ${infra.record.failure ?? "infrastructure error"}`);
  }

  const records = new Map<string, ManifestEntry>();
  const licenseRepos = new Map<string, { repo: string; info: RepoInfo }>();
  for (const out of done) {
    records.set(out.record.pathSlug, out.record);
    const key = out.repo.toLowerCase();
    if (out.fresh && out.info !== null && !licenseRepos.has(key)) licenseRepos.set(key, { repo: out.repo, info: out.info });
  }
  // A rejected entry keeps its previous record, if any, so nothing silently disappears.
  for (const [slug, prev] of previous) {
    if (!records.has(slug) && !done.some((o) => o.record.pathSlug.toLowerCase() === slug.toLowerCase()) && registryKeys.has(slug.toLowerCase())) {
      records.set(slug, prev);
    }
  }

  for (const rec of records.values()) {
    const prev = previous.get(rec.pathSlug) ?? previousByKey.get(rec.pathSlug.toLowerCase());
    const hadFiles = prev !== undefined && Object.keys(prev.files).length > 0;
    if (rec.status === "missing") {
      report.missing.push(rec.pathSlug);
      details.set(`missing:${rec.pathSlug}`, rec.failure ?? "");
    } else if (rec.status === "stale") {
      report.stale.push(rec.pathSlug);
      details.set(`stale:${rec.pathSlug}`, rec.failure ?? "");
    } else if (prev === undefined || !hadFiles) {
      report.added.push(rec.pathSlug);
    } else if (
      JSON.stringify(prev.files) !== JSON.stringify(rec.files) ||
      revisionOf(prev) !== revisionOf(rec) ||
      upstreamChange(prev, rec) !== null
    ) {
      report.changed.push(rec.pathSlug);
      details.set(
        `changed:${rec.pathSlug}`,
        [`${revLabel(prev)} -> ${revLabel(rec)}`, diffSummary(prev.files, rec.files), upstreamChange(prev, rec)]
          .filter((x): x is string => x !== null)
          .join(", "),
      );
    } else if (prev.status === "stale") {
      recovered.push(rec.pathSlug);
    }
    if (rec.flags.length > 0) {
      report.flagged.push(rec.pathSlug);
      details.set(`flagged:${rec.pathSlug}`, rec.flags.join(", "));
    }
  }

  // Removed: in the previous manifest, gone from the registry.
  for (const slug of previous.keys()) {
    if (registryKeys.has(slug.toLowerCase())) continue;
    report.removed.push(slug);
    if (typeof slug !== "string" || unsafeSlug(slug)) {
      report.rejected.push(`${String(slug)} (unsafe pathSlug in previous manifest, not deleted)`);
      continue;
    }
    try {
      await safeRm(root, [...catalogParts, ...slug.split("/")]);
      const user = slug.split("/")[0] ?? "";
      const userDir = path.join(root, ...catalogParts, user);
      const left = await readdir(userDir).catch(() => null);
      if (left !== null && left.length === 0) await safeRm(root, [...catalogParts, user]);
    } catch (err) {
      report.rejected.push(`${slug} (not deleted: ${msg(err)})`);
    }
  }

  // 5. Licenses at the pinned commit root, normalized like the skills. Only repos with a fresh
  // skill are rewritten, and a failed license lookup keeps what is there.
  const licenseParts = ["runtime", "licenses"];
  for (const { repo, info } of licenseRepos.values()) {
    if (info.licenseError !== undefined) continue;
    const dirName = repo.replace("/", "__");
    try {
      await safeRm(root, [...licenseParts, dirName]);
      for (const [name, text] of Object.entries(info.licenseFiles)) {
        if (unsafeName(name)) continue;
        await mkdir(path.join(root, ...licenseParts, dirName), { recursive: true });
        await writeFile(path.join(root, ...licenseParts, dirName, name), normalize(text).text, { encoding: "utf8", flag: "wx" });
      }
    } catch (err) {
      report.rejected.push(`licenses/${dirName} (${msg(err)})`);
    }
  }
  const keep = new Set(
    [...records.values()].filter((r) => r.upstream !== "external").map((r) => originOf(r).replace("/", "__").toLowerCase()),
  );
  const licensesDir = path.join(root, ...licenseParts);
  for (const d of await readdir(licensesDir).catch(() => [] as string[])) {
    if (keep.has(d.toLowerCase())) continue;
    try {
      await safeRm(root, [...licenseParts, d]);
    } catch (err) {
      report.rejected.push(`licenses/${d} (not deleted: ${msg(err)})`);
    }
  }

  // 6. Registry snapshot, manifest, attribution, report.
  const sorted = [...records.values()].sort((a, b) => byText(a.pathSlug, b.pathSlug));
  for (const k of Object.keys(report) as Array<keyof SyncReport>) report[k].sort(byText);
  recovered.sort(byText);
  await writeAtomic(root, ["runtime", "manifest.json"], `${JSON.stringify(sorted, null, 2)}\n`);
  await writeAtomic(root, ["runtime", "ATTRIBUTION.md"], attribution(sorted, extraEntries.length > 0));
  await writeAtomic(root, ["reports", `${today}-sync.md`], renderReport(today, sorted, report, details, recovered));
  await writeAtomic(root, ["upstream", "registry.json"], registryText);
  return report;
}

/** What changed in how the text is obtained (newly removed or moved upstream...), or null. */
function upstreamChange(prev: ManifestEntry, rec: ManifestEntry): string | null {
  if (prev.upstream === rec.upstream && prev.removedIn === rec.removedIn && prev.movedFrom === rec.movedFrom) return null;
  if (rec.upstream === "removed") return `newly removed upstream in ${rec.removedIn.slice(0, 7)}`;
  if (rec.upstream === "moved") return `newly moved from ${rec.movedFrom}`;
  if (rec.upstream === "external") return "newly an external snapshot";
  return `no longer ${prev.upstream ?? "special"} upstream`;
}

const revLabel = (r: ManifestEntry): string =>
  r.upstream === "external" ? r.source.fetchedAt.slice(0, 10) : r.source.commit.slice(0, 7) || "none";

function attribution(records: ManifestEntry[], listsExtraRegistry: boolean): string {
  const repos = new Map<string, { license: string; skills: number }>();
  const hosts = new Map<string, number>();
  for (const r of records) {
    if (r.upstream === "external") {
      hosts.set(originOf(r), (hosts.get(originOf(r)) ?? 0) + 1);
      continue;
    }
    const cur = repos.get(r.source.repo) ?? { license: r.license, skills: 0 };
    cur.skills += 1;
    repos.set(r.source.repo, cur);
  }
  const sources = listsExtraRegistry
    ? "the UI Skills registry (https://www.ui-skills.com, MIT, ibelick/ui-skills) and from repositories listed in `upstream/extra-registry.json`"
    : "the UI Skills registry (https://www.ui-skills.com, MIT, ibelick/ui-skills)";
  const lines = [
    "# Attribution",
    "",
    `Skills are third-party works collected from ${sources}.`,
    "Each source repository keeps its own license. License texts found at the pinned commit are in `licenses/<user>__<repo>/`.",
    "",
    "## Source repositories",
    "",
  ];
  for (const [repo, v] of [...repos].sort(([a], [b]) => byText(a.toLowerCase(), b.toLowerCase()))) {
    lines.push(`- ${repo}: ${v.license} (${v.skills} ${v.skills === 1 ? "skill" : "skills"})`);
  }
  if (hosts.size > 0) {
    lines.push("", "## External snapshots", "", "Pages off GitHub, license unknown (NOASSERTION), not pinned to a commit:", "");
    for (const [host, n] of [...hosts].sort(([a], [b]) => byText(a, b))) {
      lines.push(`- ${host} (${n} ${n === 1 ? "skill" : "skills"})`);
    }
  }
  const modified = records.filter((r) => r.normalized);
  lines.push("", "## Modified skills", "", "Line endings or invisible characters were normalized in:", "");
  if (modified.length === 0) lines.push("- none");
  for (const r of modified) lines.push(`- ${r.pathSlug} (${originOf(r)}, ${r.license})`);
  return `${lines.join("\n")}\n`;
}

function renderReport(
  today: string,
  records: ManifestEntry[],
  report: SyncReport,
  details: Map<string, string>,
  recovered: string[],
): string {
  const lines = [`# Sync ${today}`, "", `Skills in manifest: ${records.length}`, ""];
  const section = (key: string, items: string[], detail: (item: string) => string): void => {
    lines.push(`## ${key} (${items.length})`, "");
    if (items.length === 0) lines.push("- none");
    for (const item of items) {
      const d = detail(item);
      lines.push(d === "" ? `- ${item}` : `- ${item}: ${d}`);
    }
    lines.push("");
  };
  section("added", report.added, () => "");
  section("changed", report.changed, (s) => details.get(`changed:${s}`) ?? "");
  section("removed", report.removed, () => "");
  section("flagged", report.flagged, (s) => details.get(`flagged:${s}`) ?? "");
  section("missing", report.missing, (s) => details.get(`missing:${s}`) ?? "");
  section("stale", report.stale, (s) => details.get(`stale:${s}`) ?? "");
  section("recovered", recovered, () => "back from stale, files identical");
  const archived = records.filter((r): r is Extract<ManifestEntry, { upstream: "removed" }> => r.upstream === "removed");
  section(
    "archived (removed upstream)",
    archived.map((r) => r.pathSlug),
    (s) => {
      const r = archived.find((x) => x.pathSlug === s);
      if (r === undefined) return "";
      const moved = r.movedFrom === undefined ? "" : `, moved from ${r.movedFrom}`;
      return `${r.source.repo} pinned at ${r.source.commit.slice(0, 7)}, deleted in ${r.removedIn.slice(0, 7)}${moved}`;
    },
  );
  const moved = records.filter((r): r is Extract<ManifestEntry, { upstream: "moved" }> => r.upstream === "moved");
  section(
    "moved upstream",
    moved.map((r) => r.pathSlug),
    (s) => {
      const r = moved.find((x) => x.pathSlug === s);
      return r === undefined ? "" : `${r.source.repo}: ${r.movedFrom} -> ${r.source.path === "" ? "" : `${r.source.path}/`}${r.source.file}`;
    },
  );
  const external = records.filter((r): r is Extract<ManifestEntry, { upstream: "external" }> => r.upstream === "external");
  section(
    "external snapshots",
    external.map((r) => r.pathSlug),
    (s) => {
      const r = external.find((x) => x.pathSlug === s);
      return r === undefined ? "" : `${r.source.url} fetched ${r.source.fetchedAt} (UTC), license NOASSERTION`;
    },
  );
  section("rejected", report.rejected, () => "");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const root = path.resolve(import.meta.dirname, "..");
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" }).format(new Date());
  const report = await runSync({
    root,
    registryUrl: "https://www.ui-skills.com/skills/registry.json",
    fetchText: ghFetchText,
    repoInfo: ghRepoInfo,
    fileHistory: ghFileHistory,
    fetchExternal: ghFetchExternal,
    today,
    allowMassRemoval: process.argv.includes("--allow-mass-removal"),
  });
  for (const [k, v] of Object.entries(report)) console.log(`${k}: ${v.length}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
