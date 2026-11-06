import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { safeLocalPath, validOwner, validRepoName } from "./paths.js";

const execFileP = promisify(execFile);

const LICENSE_NAME = /^(licen[cs]e|notice|copying)([.\-_].*)?$/i;
const TIMEOUT_MS = 30_000;
const SHA = /^[0-9a-f]{40}$/;

export type RepoInfo = { commit: string; license: string; licenseFiles: Record<string, string>; licenseError?: string };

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
    throw stderrLine === undefined ? err : new Error(stderrLine.trim());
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
    try {
      const spdx = await ghApi(deps.run, [`repos/${repo}`, "--jq", '.license.spdx_id // "NONE"']);
      if (spdx === null) throw new Error("repository metadata not found");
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
    return { commit, license, licenseFiles, ...(licenseError === undefined ? {} : { licenseError }) };
  };
}

export const repoInfo = createRepoInfo({ run: ghRun, fetchText: (u) => fetchText(u) });
