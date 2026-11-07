import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { redactIds, safeLocalPath, safeRelPath, validOwner, validRepoName } from "./paths.js";

const execFileP = promisify(execFile);

const LICENSE_NAME = /^(licen[cs]e|notice|copying)([.\-_].*)?$/i;
const TIMEOUT_MS = 30_000;
const SHA = /^[0-9a-f]{40}$/;

export type RepoInfo = {
  commit: string;
  license: string;
  licenseFiles: Record<string, string>;
  licenseError?: string;
  /** GitHub's canonical `owner/repo` spelling (`full_name`), when the metadata call worked. */
  fullName?: string;
};

type FetchDeps = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  retries?: number;
};

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * GET a text URL. Returns null on 404, throws on any other failure. Retries 429, 5xx and
 * network errors with backoff; each attempt has a timeout. Text is decoded from bytes as
 * strict UTF-8 and a leading BOM is kept so normalize sees it.
 */
export async function fetchText(url: string, deps: FetchDeps = {}): Promise<string | null> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const retries = deps.retries ?? 3;
  let lastError: Error = new Error(`GET ${url} failed`);
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(500 * 2 ** (attempt - 1));
    try {
      const res = await doFetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`GET ${url} -> HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) throw Object.assign(new Error(`GET ${url} -> HTTP ${res.status}`), { fatal: true });
      const bytes = new Uint8Array(await res.arrayBuffer());
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw Object.assign(new Error(`GET ${url}: body is not valid UTF-8`), { fatal: true });
      }
    } catch (err) {
      if ((err as { fatal?: boolean }).fatal === true) throw err;
      lastError = err as Error;
    }
  }
  throw lastError;
}

export type GhRunner = (args: string[]) => Promise<{ stdout: string }>;

const ghRun: GhRunner = async (args) =>
  execFileP("gh", args, { maxBuffer: 16 * 1024 * 1024, timeout: TIMEOUT_MS });

/** `gh api` output, or null when GitHub says the thing does not exist (404, or 422 for an unknown ref). */
async function ghApi(run: GhRunner, args: string[]): Promise<string | null> {
  try {
    return (await run(["api", ...args])).stdout;
  } catch (err) {
    const text = `${(err as { stderr?: string }).stderr ?? ""} ${(err as Error).message}`;
    if (/HTTP (?:404|422)|Not Found|No commit found/i.test(text)) return null;
    // execFile's message is the command line; gh's own words are in stderr.
    const stderrLine = ((err as { stderr?: string }).stderr ?? "").split(/\r?\n/).find((l) => l.trim() !== "");
    throw stderrLine === undefined ? err : new Error(redactIds(stderrLine.trim()));
  }
}

/**
 * Build `repoInfo`: head commit of `branch`, the SPDX id GitHub detected (`NONE` when it
 * detected none) and the root license files at that commit. Null when the repository or
 * the branch does not exist. A license lookup failure never voids the commit: it sets
 * `licenseError` and leaves `license` as NOASSERTION.
 */
export function createRepoInfo(deps: { run: GhRunner; fetchText: (url: string) => Promise<string | null> }) {
  return async function repoInfo(repo: string, branch: string): Promise<RepoInfo | null> {
    const [owner = "", name = "", ...rest] = repo.split("/");
    if (rest.length > 0 || !validOwner(owner) || !validRepoName(name) || !/^[A-Za-z0-9._-]+$/.test(branch)) {
      throw new Error(`refusing to query GitHub for ${JSON.stringify(`${repo}@${branch}`)}`);
    }
    const sha = await ghApi(deps.run, [`repos/${repo}/commits/${encodeURIComponent(branch)}`, "--jq", ".sha"]);
    const commit = sha?.trim() ?? "";
    if (sha === null) return null;
    if (!SHA.test(commit)) throw new Error(`unexpected commit answer for ${repo}@${branch}`);

    let license = "NOASSERTION";
    const licenseFiles: Record<string, string> = {};
    let licenseError: string | undefined;
    let fullName: string | undefined;
    try {
      const meta = await ghApi(deps.run, [`repos/${repo}`, "--jq", '[.full_name, (.license.spdx_id // "NONE")] | @tsv']);
      if (meta === null) throw new Error("repository metadata not found");
      const [fn = "", spdx = ""] = meta.trim().split("\t");
      const [fo = "", fr = "", ...more] = fn.split("/");
      if (more.length === 0 && validOwner(fo) && validRepoName(fr)) fullName = fn;
      license = spdx.trim() || "NONE";
      const listing = await ghApi(deps.run, [
        `repos/${repo}/contents?ref=${commit}`,
        "--jq",
        '[.[] | select(.type == "file") | .name]',
      ]);
      const names = (JSON.parse(listing ?? "[]") as unknown[]).filter(
        (n): n is string => typeof n === "string" && LICENSE_NAME.test(n) && safeLocalPath(n),
      );
      for (const n of names) {
        const text = await deps.fetchText(`https://raw.githubusercontent.com/${repo}/${commit}/${encodeURIComponent(n)}`);
        if (text !== null) licenseFiles[n] = text;
      }
    } catch (err) {
      licenseError = (err as Error).message;
    }
    return {
      commit,
      license,
      licenseFiles,
      ...(licenseError === undefined ? {} : { licenseError }),
      ...(fullName === undefined ? {} : { fullName }),
    };
  };
}

export const repoInfo = createRepoInfo({ run: ghRun, fetchText: (u) => fetchText(u) });

export const MAX_EXTERNAL_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

/**
 * GET a text page off GitHub: https only, redirects only inside the same host, text/markdown or
 * text/plain only, at most 1 MiB, strict UTF-8, retry on 429/5xx. Null on 404.
 */
export async function fetchExternalText(url: string, deps: FetchDeps = {}): Promise<string | null> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const retries = deps.retries ?? 3;
  let current = new URL(url);
  if (current.protocol !== "https:") throw new Error(`external sources must use https: ${url}`);
  const host = current.host;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response | undefined;
    let lastError: Error = new Error(`GET ${current.href} failed`);
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await sleep(500 * 2 ** (attempt - 1));
      try {
        const r = await doFetch(current.href, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (r.status === 429 || r.status >= 500) {
          lastError = new Error(`GET ${current.href} -> HTTP ${r.status}`);
          continue;
        }
        res = r;
        break;
      } catch (err) {
        lastError = err as Error;
      }
    }
    if (res === undefined) throw lastError;
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (location === null) throw new Error(`GET ${current.href}: redirect without location`);
      const next = new URL(location, current);
      if (next.protocol !== "https:" || next.host !== host) {
        throw new Error(`redirect from ${host} to ${next.host} refused`);
      }
      current = next;
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GET ${current.href} -> HTTP ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (!/^\s*text\/(?:markdown|plain)\s*(?:;|$)/i.test(type)) {
      throw new Error(`unexpected content-type ${JSON.stringify(type)} from ${current.href}; expected text/markdown or text/plain`);
    }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > MAX_EXTERNAL_BYTES) throw new Error(`${current.href} is larger than 1 MiB`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body?.getReader();
    for (;;) {
      const part = reader === undefined ? { done: true as const, value: undefined } : await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_EXTERNAL_BYTES) {
        await reader?.cancel().catch(() => undefined);
        throw new Error(`${current.href} is larger than 1 MiB`);
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Error(`GET ${current.href}: body is not valid UTF-8`);
    }
  }
  throw new Error(`too many redirects from ${url}`);
}

const MAX_COMMIT_PAGES = 30;

/**
 * What the commit `sha` did to `filePath`, from its file list (100 per page; a big commit has
 * several pages): the new path when it renamed the file, null when it deleted it or does not
 * list it.
 */
async function renamedTo(run: GhRunner, repo: string, sha: string, filePath: string): Promise<string | null> {
  // filePath passed safeRelPath, so it holds no quote or backslash and is safe inside the jq string.
  const jq = `(.files | length | tostring), (.files[]? | select(.filename == "${filePath}" or .previous_filename == "${filePath}") | [.status, .filename, (.previous_filename // "")] | @tsv)`;
  for (let page = 1; page <= MAX_COMMIT_PAGES; page++) {
    const out = await ghApi(run, [`repos/${repo}/commits/${sha}?per_page=100&page=${page}`, "--jq", jq]);
    if (out === null) return null;
    const [count, ...rows] = out.split(/\r?\n/).filter((l) => l !== "");
    for (const row of rows) {
      const [status, filename, previous] = row.split("\t");
      if (status === "renamed" && previous === filePath && filename !== undefined && filename !== "") return filename;
      if (status === "removed" && filename === filePath) return null;
    }
    if (Number(count) < 100) return null;
  }
  return null;
}

/**
 * Build `fileHistory`: the last commit reachable from `head` that touched `filePath`, its first
 * parent, and the new path when that commit renamed the file. Null when the path has no history.
 */
export function createFileHistory(deps: { run: GhRunner }) {
  return async function fileHistory(
    repo: string,
    head: string,
    filePath: string,
  ): Promise<{ lastTouch: string; parent: string | null; movedTo: string | null } | null> {
    const [owner = "", name = "", ...rest] = repo.split("/");
    if (rest.length > 0 || !validOwner(owner) || !validRepoName(name) || !SHA.test(head) || !safeRelPath(filePath)) {
      throw new Error(`refusing to query history for ${JSON.stringify(`${repo}@${head}:${filePath}`)}`);
    }
    const encoded = filePath.split("/").map(encodeURIComponent).join("/");
    const touch = await ghApi(deps.run, [
      `repos/${repo}/commits?sha=${head}&path=${encoded}&per_page=1`,
      "--jq",
      ".[0].sha",
    ]);
    const lastTouch = touch?.trim() ?? "";
    if (!SHA.test(lastTouch)) return null;
    const movedTo = await renamedTo(deps.run, repo, lastTouch, filePath);
    const parentOut = await ghApi(deps.run, [`repos/${repo}/git/commits/${lastTouch}`, "--jq", ".parents[0].sha"]);
    const parent = parentOut?.trim() ?? "";
    return { lastTouch, parent: SHA.test(parent) ? parent : null, movedTo };
  };
}

export const fileHistory = createFileHistory({ run: ghRun });
