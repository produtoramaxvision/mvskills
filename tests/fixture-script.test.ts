import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "fixtures", "make-runtime.mjs");
const COMMITTED = path.join(here, "fixtures", "runtime");

const run = (dir: string) => spawnSync(process.execPath, [SCRIPT, dir], { encoding: "utf8" });

/** Relative path -> bytes (hex), for every file under dir. */
function tree(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, tree(dir, r));
    else out[r] = readFileSync(path.join(dir, r)).toString("hex");
  }
  return out;
}

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mvskills-fix-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("tests/fixtures/make-runtime.mjs", () => {
  it("refuses a non-empty directory and leaves its files alone", () => {
    const victim = path.join(tmp, "victim");
    mkdirSync(path.join(victim, "sub"), { recursive: true });
    writeFileSync(path.join(victim, "keep.txt"), "keep");
    writeFileSync(path.join(victim, "manifest.json"), "[]");
    writeFileSync(path.join(victim, "sub", "deep.txt"), "deep");
    const r = run(victim);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refusing");
    expect(readFileSync(path.join(victim, "keep.txt"), "utf8")).toBe("keep");
    expect(readFileSync(path.join(victim, "manifest.json"), "utf8")).toBe("[]");
    expect(readFileSync(path.join(victim, "sub", "deep.txt"), "utf8")).toBe("deep");
  });

  it("refuses an existing file", () => {
    const f = path.join(tmp, "a-file");
    writeFileSync(f, "x");
    expect(run(f).status).toBe(1);
    expect(readFileSync(f, "utf8")).toBe("x");
  });

  it("generates into a new directory byte for byte equal to the committed fixture", () => {
    const out = path.join(tmp, "fresh");
    const r = run(out);
    expect(r.status, r.stderr).toBe(0);
    expect(tree(out)).toEqual(tree(COMMITTED));
  });

  it("generates into an existing empty directory", () => {
    const out = path.join(tmp, "empty");
    mkdirSync(out);
    expect(run(out).status).toBe(0);
    expect(tree(out)).toEqual(tree(COMMITTED));
  });
});
