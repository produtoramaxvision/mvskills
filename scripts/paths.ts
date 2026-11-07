import { lstat } from "node:fs/promises";
import path from "node:path";

const SEGMENT = /^[A-Za-z0-9._-]+$/;
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** One path segment that is safe in a URL and on disk: charset, no dots-only, no `..`, no trailing dot. */
export function safeSegment(seg: string): boolean {
  return SEGMENT.test(seg) && !seg.includes("..") && !/^\.+$/.test(seg) && !seg.endsWith(".");
}

/** Safe segments joined by `/`. */
export function safeRelPath(p: string): boolean {
  return p !== "" && p.split("/").every(safeSegment);
}

/** A name that may be created locally: safe segments, no Windows reserved device names, no leading dot. */
export function safeLocalPath(p: string): boolean {
  return safeRelPath(p) && !p.split("/").some((s) => RESERVED.test(s) || s.startsWith("."));
}

/** True when a relative name could escape or misbehave on disk (POSIX or Windows). */
export function unsafeName(name: string): boolean {
  return !safeLocalPath(name);
}

/** A pathSlug is exactly `<user>/<name>`, both safe. */
export function unsafeSlug(slug: string): boolean {
  return unsafeName(slug) || slug.split("/").length !== 2;
}

export const validOwner = (s: string): boolean => /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(s);
export const validRepoName = (s: string): boolean => /^[A-Za-z0-9._-]{1,100}$/.test(s) && !/^\.+$/.test(s);

/**
 * Strip what identifies a request or an account from a third-party error text (GitHub's request
 * IDs, user and installation IDs, the timestamp that goes with them), so a `failure` that is
 * committed or shown to a model carries no id and does not change on every run.
 */
export function redactIds(text: string): string {
  return text
    .replace(/\b(user|org|organization|enterprise|installation|app|client|account) ID \d+/gi, "$1 ID <id>")
    .replace(/\bX-GitHub-Request-Id:? ?\S+/gi, "X-GitHub-Request-Id <id>")
    .replace(/\brequest[ -]?ID:? ?[0-9A-F]{4,}(?::[0-9A-F]{2,}){2,}\b/gi, "request ID <id>")
    .replace(/\b[0-9A-F]{4,}(?::[0-9A-F]{2,}){2,}\b/g, "<id>")
    .replace(/ and timestamp \d{4}-\d{2}-\d{2}[ T][\d:]+(?: ?UTC|Z)?/gi, "");
}

/** True when `name` resolves inside `dir`. */
export function insideDir(dir: string, name: string): boolean {
  const full = path.resolve(dir, name);
  return full.startsWith(path.resolve(dir) + path.sep);
}

/**
 * Refuse a symlink or junction at any component of `parts` below `root`
 * (the root itself is the operator's). Missing components end the walk.
 */
export async function assertNoLinks(root: string, parts: readonly string[]): Promise<void> {
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try {
      st = await lstat(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    if (st.isSymbolicLink()) throw new Error(`refusing symlink or junction at ${path.relative(root, cur)}`);
  }
}
