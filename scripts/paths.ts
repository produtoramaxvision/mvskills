import path from "node:path";

/** True when a relative name could escape or misbehave on disk (POSIX or Windows). */
export function unsafeName(name: string): boolean {
  if (name === "" || name.includes("..") || name.includes("\\") || name.includes(":")) return true;
  if (/[\u0000-\u001f]/.test(name)) return true;
  return name.split("/").some((seg) => seg === "" || seg === "." || /[. ]$/.test(seg));
}

/** A pathSlug is exactly `<user>/<name>`, both safe. */
export function unsafeSlug(slug: string): boolean {
  return unsafeName(slug) || slug.split("/").length !== 2;
}

/** True when `name` resolves inside `dir`. */
export function insideDir(dir: string, name: string): boolean {
  const full = path.resolve(dir, name);
  return full.startsWith(path.resolve(dir) + path.sep);
}
