import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fetchText as ghFetchText, repoInfo as ghRepoInfo } from "./github.js";
import { insideDir, unsafeName, unsafeSlug } from "./paths.js";
import { normalize, scanFileName, scanText } from "./scan.js";
import type { FlagCode } from "./scan.js";

export type ManifestEntry = {
  pathSlug: string;
  name: string;
  description: string;
  topics: string[];
  source: { repo: string; commit: string; path: string };
  license: string;
  files: Record<string, string>;
  flags: FlagCode[];
  normalized: boolean;
  status?: "missing" | "stale";
};

export type SyncReport = {
  added: string[];
  changed: string[];
  removed: string[];
  flagged: string[];
  missing: string[];
  stale: string[];
  rejected: string[];
};

type RepoInfo = { commit: string; license: string; licenseFiles: Record<string, string> };

export type SyncOptions = {
  root: string;
  registryUrl: string;
  fetchText(url: string): Promise<string | null>;
  repoInfo(repo: string, branch: string): Promise<RepoInfo | null>;
  today: string;
};

const RAW = "https://raw.githubusercontent.com";
const CONCURRENCY = 8;
const SKILL_URL =
  /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(?:(.+)\/)?SKILL\.md$/;

type Entry = {
  pathSlug: string;
  name: string;
  description: string;
  topics: string[];
  rawUrl: string;
  files: string[];
};

type Parsed = { repo: string; branch: string; srcPath: string };

type Outcome = { record: ManifestEntry; repo: string; info: RepoInfo | null };

const sha256 = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Validate one registry entry. Returns the entry or the reason it is rejected. */
function parseEntry(raw: unknown): { entry: Entry } | { slug: string; reason: string } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const slug = typeof r.pathSlug === "string" ? r.pathSlug : "(no pathSlug)";
  if (typeof r.pathSlug !== "string" || unsafeSlug(r.pathSlug)) return { slug, reason: "unsafe pathSlug" };
  if (typeof r.rawUrl !== "string" || typeof r.name !== "string") return { slug, reason: "malformed entry" };
  const files = r.files === undefined ? [] : r.files;
  const topics = r.topics === undefined ? [] : r.topics;
  if (!isStrings(files) || !isStrings(topics)) return { slug, reason: "malformed entry" };
  for (const f of files) {
    if (unsafeName(f)) return { slug, reason: `unsafe file name ${JSON.stringify(f)}` };
  }
  return {
    entry: {
      pathSlug: r.pathSlug,
      name: r.name,
      description: typeof r.description === "string" ? r.description : "",
      topics,
      rawUrl: r.rawUrl,
      files: [...new Set(files)].filter((f) => f !== "SKILL.md"),
    },
  };
}

function parseRawUrl(rawUrl: string): Parsed | null {
  const m = SKILL_URL.exec(rawUrl);
  if (m === null) return null;
  const user = m[1] ?? "";
  const repo = m[2] ?? "";
  const branch = m[3] ?? "";
  const srcPath = m[4] ?? "";
  if (unsafeName(user) || unsafeName(repo) || unsafeName(branch)) return null;
  if (srcPath !== "" && unsafeName(srcPath)) return null;
  return { repo: `${user}/${repo}`, branch, srcPath };
}

const encodePath = (p: string): string => p.split("/").map(encodeURIComponent).join("/");

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Make `<catalog>/<user>` a real directory; a symlink or junction in the way is unlinked, never followed. */
async function ensureUserDir(catalog: string, user: string): Promise<void> {
  const userDir = path.join(catalog, user);
  const st = await lstat(userDir).catch(() => null);
  if (st?.isSymbolicLink()) await rm(userDir, { force: true });
  await mkdir(userDir, { recursive: true });
}

/** Create a fresh, empty skill directory; a symlink or junction in the way is unlinked, never followed. */
async function freshSkillDir(catalog: string, slug: string): Promise<string> {
  const dir = path.join(catalog, slug);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir);
  return dir;
}

async function writeText(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, { encoding: "utf8", flag: "wx" });
}

export async function runSync(opts: SyncOptions): Promise<SyncReport> {
  const { root, today } = opts;
  const runtime = path.join(root, "runtime");
  const catalog = path.join(runtime, "catalog");
  const report: SyncReport = {
    added: [],
    changed: [],
    removed: [],
    flagged: [],
    missing: [],
    stale: [],
    rejected: [],
  };

  // 1. Registry. Unreadable -> throw.
  const registryText = await opts.fetchText(opts.registryUrl);
  if (registryText === null) throw new Error(`registry not found: ${opts.registryUrl}`);
  let rawEntries: unknown[];
  try {
    const parsed = JSON.parse(registryText) as { registry?: unknown };
    if (!Array.isArray(parsed.registry)) throw new Error("no registry array");
    rawEntries = parsed.registry;
  } catch (err) {
    throw new Error(`registry unreadable: ${(err as Error).message}`);
  }
  await mkdir(path.join(root, "upstream"), { recursive: true });
  await writeFile(path.join(root, "upstream", "registry.json"), registryText, "utf8");

  const previousRaw = await readJson(path.join(runtime, "manifest.json"));
  const previous = new Map<string, ManifestEntry>(
    (Array.isArray(previousRaw) ? (previousRaw as ManifestEntry[]) : []).map((e) => [e.pathSlug, e]),
  );

  const entries: Entry[] = [];
  const registrySlugs = new Set<string>();
  for (const raw of rawEntries) {
    const parsed = parseEntry(raw);
    if ("reason" in parsed) {
      report.rejected.push(`${parsed.slug} (${parsed.reason})`);
      registrySlugs.add(parsed.slug);
    } else if (registrySlugs.has(parsed.entry.pathSlug)) {
      report.rejected.push(`${parsed.entry.pathSlug} (duplicate pathSlug)`);
    } else {
      registrySlugs.add(parsed.entry.pathSlug);
      entries.push(parsed.entry);
    }
  }

  // 2. Repo info, once per repo + branch. A throwing lookup counts as "not available".
  const infoCache = new Map<string, Promise<RepoInfo | null>>();
  const infoFor = (repo: string, branch: string): Promise<RepoInfo | null> => {
    const key = `${repo.toLowerCase()}@${branch}`;
    let p = infoCache.get(key);
    if (p === undefined) {
      p = opts.repoInfo(repo, branch).catch(() => null);
      infoCache.set(key, p);
    }
    return p;
  };
  const download = async (url: string): Promise<string | null> => {
    try {
      return await opts.fetchText(url);
    } catch {
      return null;
    }
  };

  // A user dir is prepared once (lazily, so a user with no downloads gets none); workers share the promise.
  const userDirs = new Map<string, Promise<void>>();
  const userDirOnce = (user: string): Promise<void> => {
    let p = userDirs.get(user);
    if (p === undefined) {
      p = ensureUserDir(catalog, user);
      userDirs.set(user, p);
    }
    return p;
  };

  // 3-4. Per skill: download at the pinned commit, scan raw, normalize, hash, write.
  const processEntry = async (entry: Entry): Promise<Outcome | null> => {
    const parsed = parseRawUrl(entry.rawUrl);
    if (parsed === null) {
      report.rejected.push(`${entry.pathSlug} (unsupported rawUrl)`);
      return null;
    }
    const prev = previous.get(entry.pathSlug);
    const info = await infoFor(parsed.repo, parsed.branch);
    const base = {
      pathSlug: entry.pathSlug,
      name: entry.name,
      description: entry.description,
      topics: entry.topics,
    };
    const source = { repo: parsed.repo, commit: info?.commit ?? "", path: parsed.srcPath };

    // Had files before: keep them and the record, mark stale. Never had: missing.
    const failed = (): Outcome => {
      if (prev !== undefined && Object.keys(prev.files).length > 0) {
        return { record: { ...prev, status: "stale" }, repo: parsed.repo, info };
      }
      return {
        record: {
          ...base,
          source,
          license: info?.license ?? "NOASSERTION",
          files: {},
          flags: [],
          normalized: false,
          status: "missing",
        },
        repo: parsed.repo,
        info,
      };
    };
    if (info === null) return failed();

    const dirUrl = `${RAW}/${parsed.repo}/${info.commit}/${parsed.srcPath === "" ? "" : `${encodePath(parsed.srcPath)}/`}`;
    const texts = new Map<string, string>();
    for (const file of ["SKILL.md", ...entry.files]) {
      const text = await download(dirUrl + encodePath(file));
      if (text === null) return failed();
      texts.set(file, text);
    }

    const flags = new Set<FlagCode>();
    let normalized = false;
    const hashes: Record<string, string> = {};
    const stored = new Map<string, string>();
    for (const file of [...texts.keys()].sort(byText)) {
      const raw = texts.get(file) ?? "";
      // Scan the raw text (scanText folds internally); store and hash the normalized text.
      for (const f of scanText(raw)) flags.add(f);
      if (file !== "SKILL.md") for (const f of scanFileName(file)) flags.add(f);
      const n = normalize(raw);
      if (n.changed) normalized = true;
      stored.set(file, n.text);
      hashes[file] = sha256(Buffer.from(n.text, "utf8"));
    }

    await userDirOnce(entry.pathSlug.split("/")[0] ?? "");
    const dir = await freshSkillDir(catalog, entry.pathSlug);
    for (const [file, text] of stored) {
      if (!insideDir(dir, file)) {
        await rm(dir, { recursive: true, force: true });
        report.rejected.push(`${entry.pathSlug} (file escapes the skill directory)`);
        return null;
      }
      await writeText(path.join(dir, file), text);
    }
    return {
      record: {
        ...base,
        source,
        license: info.license,
        files: hashes,
        flags: [...flags].sort(),
        normalized,
      },
      repo: parsed.repo,
      info,
    };
  };

  const outcomes: (Outcome | null)[] = new Array<Outcome | null>(entries.length).fill(null);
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

  const records = new Map<string, ManifestEntry>();
  const licenseRepos = new Map<string, { repo: string; info: RepoInfo }>();
  for (const out of outcomes) {
    if (out === null) continue;
    records.set(out.record.pathSlug, out.record);
    const key = out.repo.toLowerCase();
    if (out.info !== null && !licenseRepos.has(key)) licenseRepos.set(key, { repo: out.repo, info: out.info });
  }
  // A rejected entry keeps its previous record, if any, so nothing silently disappears.
  for (const [slug, prev] of previous) {
    if (!records.has(slug) && registrySlugs.has(slug)) records.set(slug, prev);
  }

  for (const rec of records.values()) {
    const prev = previous.get(rec.pathSlug);
    const hadFiles = prev !== undefined && Object.keys(prev.files).length > 0;
    if (rec.status === "missing") report.missing.push(rec.pathSlug);
    else if (rec.status === "stale") report.stale.push(rec.pathSlug);
    else if (prev === undefined || !hadFiles) report.added.push(rec.pathSlug);
    else if (
      JSON.stringify(prev.files) !== JSON.stringify(rec.files) ||
      prev.source.commit !== rec.source.commit
    ) {
      report.changed.push(rec.pathSlug);
    }
    if (rec.flags.length > 0) report.flagged.push(rec.pathSlug);
  }

  // Removed: in the previous manifest, gone from the registry.
  for (const slug of previous.keys()) {
    if (registrySlugs.has(slug)) continue;
    report.removed.push(slug);
    if (typeof slug !== "string" || unsafeSlug(slug)) {
      report.rejected.push(`${String(slug)} (unsafe pathSlug in previous manifest, not deleted)`);
      continue;
    }
    await rm(path.join(catalog, slug), { recursive: true, force: true });
    const userDir = path.join(catalog, slug.split("/")[0] ?? "");
    const left = await readdir(userDir).catch(() => null);
    if (left !== null && left.length === 0) await rm(userDir, { recursive: true, force: true });
  }

  // 5. Licenses at the pinned commit root, normalized like the skills. A repo whose lookup
  // failed this run keeps its previous license files.
  const licensesDir = path.join(runtime, "licenses");
  for (const { repo, info } of licenseRepos.values()) {
    if (Object.keys(info.licenseFiles).length === 0) continue;
    const dir = path.join(licensesDir, repo.replace("/", "__"));
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    for (const [name, text] of Object.entries(info.licenseFiles)) {
      if (unsafeName(name) || name.includes("/")) continue;
      await writeText(path.join(dir, name), normalize(text).text);
    }
  }
  const keep = new Set([...records.values()].map((r) => r.source.repo.replace("/", "__").toLowerCase()));
  for (const d of await readdir(licensesDir).catch(() => [] as string[])) {
    if (!keep.has(d.toLowerCase())) await rm(path.join(licensesDir, d), { recursive: true, force: true });
  }

  // 6. Manifest, attribution, report.
  const sorted = [...records.values()].sort((a, b) => byText(a.pathSlug, b.pathSlug));
  await mkdir(runtime, { recursive: true });
  await writeFile(path.join(runtime, "manifest.json"), `${JSON.stringify(sorted, null, 2)}\n`, "utf8");
  await writeFile(path.join(runtime, "ATTRIBUTION.md"), attribution(sorted), "utf8");
  for (const k of Object.keys(report) as (keyof SyncReport)[]) report[k].sort(byText);
  await mkdir(path.join(root, "reports"), { recursive: true });
  await writeFile(path.join(root, "reports", `${today}-sync.md`), renderReport(today, sorted.length, report), "utf8");
  return report;
}

function attribution(records: ManifestEntry[]): string {
  const repos = new Map<string, { license: string; skills: number }>();
  for (const r of records) {
    const cur = repos.get(r.source.repo) ?? { license: r.license, skills: 0 };
    cur.skills += 1;
    repos.set(r.source.repo, cur);
  }
  const lines = [
    "# Attribution",
    "",
    "Skills are third-party works collected from the UI Skills registry (https://www.ui-skills.com, MIT, ibelick/ui-skills).",
    "Each source repository keeps its own license. License texts found at the pinned commit are in `licenses/<user>__<repo>/`.",
    "",
    "## Source repositories",
    "",
  ];
  for (const [repo, v] of [...repos].sort(([a], [b]) => byText(a.toLowerCase(), b.toLowerCase()))) {
    lines.push(`- ${repo}: ${v.license} (${v.skills} ${v.skills === 1 ? "skill" : "skills"})`);
  }
  const modified = records.filter((r) => r.normalized);
  lines.push("", "## Modified skills", "", "Line endings or invisible characters were normalized in:", "");
  if (modified.length === 0) lines.push("- none");
  for (const r of modified) lines.push(`- ${r.pathSlug} (${r.source.repo}, ${r.license})`);
  return `${lines.join("\n")}\n`;
}

function renderReport(today: string, total: number, report: SyncReport): string {
  const lines = [`# Sync ${today}`, "", `Skills in manifest: ${total}`, ""];
  for (const key of ["added", "changed", "removed", "flagged", "missing", "stale", "rejected"] as const) {
    lines.push(`## ${key} (${report[key].length})`, "");
    if (report[key].length === 0) lines.push("- none");
    for (const slug of report[key]) lines.push(`- ${slug}`);
    lines.push("");
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const root = path.resolve(import.meta.dirname, "..");
  const report = await runSync({
    root,
    registryUrl: "https://www.ui-skills.com/skills/registry.json",
    fetchText: ghFetchText,
    repoInfo: ghRepoInfo,
    today: new Date().toISOString().slice(0, 10),
  });
  for (const [k, v] of Object.entries(report)) console.log(`${k}: ${v.length}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
