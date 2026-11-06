import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

const LICENSE_NAMES = [
  "LICENSE",
  "LICENSE.md",
  "LICENSE.txt",
  "NOTICE",
  "NOTICE.md",
  "COPYING",
] as const;

/** GET a text URL. Returns null on 404, throws on any other failure. */
export async function fetchText(url: string): Promise<string | null> {
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return await res.text();
}

/** `gh api <endpoint>` as JSON. Returns null when GitHub answers 404. */
async function ghJson(endpoint: string): Promise<unknown> {
  try {
    const { stdout } = await run("gh", ["api", endpoint], { maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (err) {
    const text = `${(err as { stderr?: string }).stderr ?? ""} ${(err as Error).message}`;
    if (/HTTP 404|Not Found/i.test(text)) return null;
    throw err;
  }
}

/**
 * Head commit of `branch`, the SPDX license id GitHub detected (`NONE` when it
 * detected none) and the root license files at that commit. Null when the
 * repository or the branch does not exist.
 */
export async function repoInfo(
  repo: string,
  branch: string,
): Promise<{ commit: string; license: string; licenseFiles: Record<string, string> } | null> {
  const info = (await ghJson(`repos/${repo}`)) as { license?: { spdx_id?: string } | null } | null;
  if (info === null) return null;
  const head = (await ghJson(`repos/${repo}/commits/${encodeURIComponent(branch)}`)) as {
    sha?: string;
  } | null;
  if (head === null || typeof head.sha !== "string") return null;
  const licenseFiles: Record<string, string> = {};
  for (const name of LICENSE_NAMES) {
    const text = await fetchText(`https://raw.githubusercontent.com/${repo}/${head.sha}/${name}`);
    if (text !== null) licenseFiles[name] = text;
  }
  return { commit: head.sha, license: info.license?.spdx_id ?? "NONE", licenseFiles };
}
