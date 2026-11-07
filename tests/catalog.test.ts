import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ManifestEntry } from "../scripts/sync.js";
import { loadCatalog, missingMessage, readSkillFile, renderSkill, searchSkills } from "../server/src/catalog.js";
import type { Catalog } from "../server/src/catalog.js";
import { insideDir, unsafeName } from "../scripts/paths.js";

// Pass-through mock that makes readFile fail with an EPERM whose message holds the absolute path.
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    readFile: (async (p: Parameters<typeof real.readFile>[0], ...rest: unknown[]) => {
      if (String(p).includes("eperm-skill")) {
        throw Object.assign(new Error(`EPERM: operation not permitted, open '${String(p)}'`), { code: "EPERM" });
      }
      return (real.readFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as typeof real.readFile,
  };
});

const h = (b: Buffer | string): string => `sha256:${createHash("sha256").update(b).digest("hex")}`;

const rec = (pathSlug: string, files: Record<string, string>, extra: Record<string, unknown> = {}): ManifestEntry => ({
  pathSlug,
  name: pathSlug.split("/").pop() ?? pathSlug,
  description: "test",
  topics: [],
  source: { repo: "e/e", commit: "c", path: "", file: "SKILL.md" },
  license: "MIT",
  files,
  flags: [],
  normalized: false,
  ...extra,
});

let base: string;
let root: string;
let cat: Catalog;
const SECRET_ROOT = "SECRET-IN-RUNTIME-ROOT\n";
const SECRET_ABOVE = "SECRET-ABOVE-RUNTIME\n";

const put = (rel: string, text: string | Buffer): string => {
  const p = path.join(root, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
  return h(typeof text === "string" ? Buffer.from(text) : text);
};

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "mvskills-cat-"));
  root = path.join(base, "runtime");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "secret.txt"), SECRET_ROOT);
  writeFileSync(path.join(base, "secret.txt"), SECRET_ABOVE);
  writeFileSync(path.join(base, "SKILL.md"), SECRET_ABOVE);
  cat = { root, source: "mvskills@test", records: [] };
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("path guards (every hash below is correct, so only the guards can refuse)", () => {
  // Records are built in memory, bypassing loadCatalog, to pin the read-time guards on their own.
  const cases: Array<[string, () => { r: ManifestEntry; file: string }]> = [
    [
      "file key climbing out of the skill directory",
      () => {
        const ok = put("catalog/evil/escape/SKILL.md", "# escape\n");
        return { r: rec("evil/escape", { "SKILL.md": ok, "../../../secret.txt": h(SECRET_ROOT) }), file: "../../../secret.txt" };
      },
    ],
    [
      "file key with backslashes",
      () => {
        const ok = put("catalog/evil/backslash/SKILL.md", "# bs\n");
        return {
          r: rec("evil/backslash", { "SKILL.md": ok, "..\\..\\..\\secret.txt": h(SECRET_ROOT) }),
          file: "..\\..\\..\\secret.txt",
        };
      },
    ],
    [
      "pathSlug that is ..",
      () => ({ r: rec("../..", { "SKILL.md": h(SECRET_ABOVE) }), file: "SKILL.md" }),
    ],
    [
      "three-segment pathSlug",
      () => {
        const ok = put("catalog/evil/three/deep/SKILL.md", "# deep\n");
        return { r: rec("evil/three/deep", { "SKILL.md": ok }), file: "SKILL.md" };
      },
    ],
    [
      "absolute file key",
      () => {
        const abs = path.join(root, "secret.txt").replaceAll("\\", "/");
        const ok = put("catalog/evil/abs/SKILL.md", "# abs\n");
        return { r: rec("evil/abs", { "SKILL.md": ok, [abs]: h(SECRET_ROOT) }), file: abs };
      },
    ],
  ];

  it.each(cases)("refuses %s", async (_label, build) => {
    const { r, file } = build();
    const err = await readSkillFile(cat, r, file).then(
      (text) => `SERVED: ${text}`,
      (e: Error) => e.message,
    );
    expect(err).not.toMatch(/^SERVED/);
    expect(err).not.toContain("SECRET");
    expect(err).toMatch(/unsafe|escapes/);
  });

  it("get_skill errors and missing messages carry no request or user ids", async () => {
    const { redactIds, } = await import("../scripts/paths.js");
    const text = "HTTP 403 for user ID 98765432, request ID 1A2B:3C4D:5E6F:7A8B:9C0D and timestamp 2026-11-06 13:15:00 UTC; X-GitHub-Request-Id: ABCD:1234:5678 end";
    expect(redactIds(text)).toBe("HTTP 403 for user ID <id>, request ID <id>; X-GitHub-Request-Id <id> end");
    expect(redactIds("alice/request-idea requestidbadge request IDs request id")).toBe("alice/request-idea requestidbadge request IDs request id");
    expect(redactIds("parent 5555555 of the removing commit, 1 MiB, HTTP 404")).toBe("parent 5555555 of the removing commit, 1 MiB, HTTP 404");
    const dir = mkdtempSync(path.join(base, "m-"));
    const missing = rec("zed/limited", {}, { status: "missing", failure: "rate limit for user ID 42424242 request ID AB12:CD34:EF56" });
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify([missing]));
    const cat = await loadCatalog(dir);
    const message = missingMessage(cat.records[0]!);
    expect(message).toContain("user ID <id> request ID <id>");
    expect(message).not.toMatch(/42424242|AB12/);
  });

  it("loadCatalog rejects the same hostile manifests, naming the record index and pathSlug", async () => {
    const hostile: Array<[ManifestEntry, RegExp]> = [
      [rec("evil/escape", { "../../../secret.txt": h(SECRET_ROOT) }), /record 0 \(evil\/escape\).*unsafe file name/],
      [rec("evil/b", { "..\\x": "sha256:0" }), /record 0 \(evil\/b\).*unsafe file name/],
      [rec("../..", {}), /record 0 \(\.\.\/\.\.\).*pathSlug/],
      [rec("evil/three/deep", {}), /record 0 \(evil\/three\/deep\).*pathSlug/],
      [rec("evil/abs", { "C:/x/y": "sha256:0" }), /record 0 \(evil\/abs\).*unsafe file name/],
      [rec("evil/topics", {}, { topics: [1] as unknown as string[] }), /record 0 \(evil\/topics\).*topics/],
      [rec("evil/flags", {}, { flags: [1] as unknown as never[] }), /record 0 \(evil\/flags\).*flags/],
      [rec("evil/hash", { "SKILL.md": 5 as unknown as string }), /record 0 \(evil\/hash\).*hash/],
      [rec("evil/src", {}, { source: { repo: 1 } as never }), /record 0 \(evil\/src\).*source/],
      [rec("evil/up", {}, { upstream: "weird" }), /record 0 \(evil\/up\).*upstream/],
      [rec("evil/rm", {}, { upstream: "removed" }), /record 0 \(evil\/rm\).*removedIn/],
      [rec("evil/rm2", {}, { upstream: "removed", removedIn: "../x" }), /record 0 \(evil\/rm2\).*removedIn/],
      [rec("evil/rm3", {}, { removedIn: "abcdef1" }), /record 0 \(evil\/rm3\).*removedIn/],
      [rec("evil/ext", {}, { upstream: "external" }), /record 0 \(evil\/ext\).*source\.url/],
      [rec("evil/ext2", {}, { upstream: "external", source: { url: "http://x.io/a", fetchedAt: "2026-11-06T00:00:00Z" } }), /record 0 \(evil\/ext2\).*https/],
      [rec("evil/mv", {}, { upstream: "moved" }), /record 0 \(evil\/mv\).*movedFrom/],
      [rec("evil/mv2", {}, { upstream: "moved", movedFrom: "../x/SKILL.md" }), /record 0 \(evil\/mv2\).*movedFrom/],
      [rec("evil/mv3", {}, { movedFrom: "a/SKILL.md" }), /record 0 \(evil\/mv3\).*movedFrom/],
      [rec("evil/mv4", {}, { upstream: "removed", removedIn: "abcdef1", movedFrom: "../x" }), /record 0 \(evil\/mv4\).*movedFrom/],
      [rec("evil/ext4", {}, { upstream: "external", source: { url: "https://[::1", fetchedAt: "2026-11-06T00:00:00Z" } }), /record 0 \(evil\/ext4\).*valid https URL/],
      [rec("evil/ext5", {}, { upstream: "external", source: { url: "https://a%zz", fetchedAt: "2026-11-06T00:00:00Z" } }), /record 0 \(evil\/ext5\).*valid https URL/],
      [rec("evil/ext3", {}, { upstream: "external", source: { url: "https://x.io/a", fetchedAt: "yesterday" } }), /record 0 \(evil\/ext3\).*ISO/],
    ];
    for (const [r, re] of hostile) {
      const dir = mkdtempSync(path.join(base, "m-"));
      writeFileSync(path.join(dir, "manifest.json"), JSON.stringify([r]));
      await expect(loadCatalog(dir)).rejects.toThrow(re);
    }
  });

  it("loadCatalog refuses a manifest.json that is a link", async (ctx) => {
    const dir = mkdtempSync(path.join(base, "l-"));
    writeFileSync(path.join(dir, "real.json"), "[]");
    try {
      await symlink(path.join(dir, "real.json"), path.join(dir, "manifest.json"), "file");
    } catch (err) {
      ctx.skip(`OS denied symlink creation (${(err as NodeJS.ErrnoException).code}); enable Developer Mode or run elevated to run this test`);
    }
    await expect(loadCatalog(dir)).rejects.toThrow(/regular file/);
  });
});

describe("read limits and error text", () => {
  it("refuses a file over 1 MiB before reading it", async () => {
    const big = Buffer.alloc(1024 * 1024 + 1, 97);
    const hash = put("catalog/big/one/SKILL.md", big);
    await expect(readSkillFile(cat, rec("big/one", { "SKILL.md": hash }), "SKILL.md")).rejects.toThrow(/larger than/);
  });

  it("an fs error is mapped to a path-free message", async () => {
    const hash = put("catalog/eperm-skill/one/SKILL.md", "x");
    const err = await readSkillFile(cat, rec("eperm-skill/one", { "SKILL.md": hash }), "SKILL.md").catch((e: Error) => e.message);
    expect(err).toBe("eperm-skill/one/SKILL.md could not be read (EPERM)");
    expect(err).not.toContain(base);
  });
});

describe("renderSkill performance", () => {
  it("a run of 200k newlines before the text renders in under 1 s", async () => {
    const body = `${"\n".repeat(200_000)}x`;
    const hash = put("catalog/slow/one/SKILL.md", body);
    const extra = put("catalog/slow/one/x.md", "x\n");
    const r = rec("slow/one", { "SKILL.md": hash, "x.md": extra });
    const t0 = performance.now();
    const text = await renderSkill(cat, r);
    const ms = performance.now() - t0;
    expect(text.endsWith("x\n\n[mvskills] Extra files (use get_skill_file): x.md")).toBe(true);
    expect(ms).toBeLessThan(1000);
  });

  it("trims every trailing newline before the extras line", async () => {
    const hash = put("catalog/trim/one/SKILL.md", "body\n\n\n\n");
    const extra = put("catalog/trim/one/x.md", "x\n");
    const text = await renderSkill(cat, rec("trim/one", { "SKILL.md": hash, "x.md": extra }));
    expect(text).toBe("body\n\n[mvskills] Extra files (use get_skill_file): x.md");
  });
});

describe("searchSkills limits", () => {
  const many: Catalog = {
    root,
    source: "mvskills@test",
    records: Array.from({ length: 60 }, (_, i) => rec(`user/skill-${String(i).padStart(2, "0")}`, {})),
  };

  it("defaults to 50 and reports the total", () => {
    const out = searchSkills(many, {});
    expect(out.skills).toHaveLength(50);
    expect(out.total).toBe(60);
  });

  it("returns all 60 with limit 200", () => {
    const out = searchSkills(many, { limit: 200 });
    expect(out.skills).toHaveLength(60);
    expect(out.total).toBe(60);
  });
});

describe("insideDir invariant", () => {
  // Deterministic generator: no name that unsafeName accepts may resolve outside the directory.
  const pool = [
    ".", "..", "...", String.fromCodePoint(0xFF0E), String.fromCodePoint(0xFF0E, 0xFF0E), String.fromCodePoint(0xFF0F), String.fromCodePoint(0x2025), String.fromCodePoint(0x2024), String.fromCodePoint(0x2215), String.fromCodePoint(0x29F8), "\0", " ", "\\", ":",
    "a", "b.md", "CON", "nul.txt", ".hidden", "x ", "x.", "C:", "~", "%2e%2e", String.fromCodePoint(0x202E), "\n", "*", "?",
  ];
  const seps = ["/", "\\", "//", ""];
  let seed = 12345;
  const rnd = (n: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const names: string[] = [...pool];
  for (let i = 0; i < 20000; i++) {
    const parts = Array.from({ length: 1 + rnd(5) }, () => pool[rnd(pool.length)]!);
    let name = parts[0]!;
    for (const part of parts.slice(1)) name += seps[rnd(seps.length)]! + part;
    names.push(name);
  }

  it("!unsafeName(f) implies insideDir(dir, f) for a broad generated set", () => {
    const dir = path.join(tmpdir(), "mvskills-dir", "catalog", "user", "skill");
    let accepted = 0;
    for (const f of names) {
      if (unsafeName(f)) continue;
      accepted++;
      expect(insideDir(dir, f), JSON.stringify(f)).toBe(true);
    }
    expect(accepted).toBeGreaterThan(0);
    expect(names.some((f) => unsafeName(f))).toBe(true);
  });

  it("insideDir itself refuses the classic escapes", () => {
    const dir = path.join(tmpdir(), "mvskills-dir", "catalog", "user", "skill");
    for (const f of ["../x", "../../x", "a/../../x", "..", "."]) expect(insideDir(dir, f), f).toBe(false);
  });
});
