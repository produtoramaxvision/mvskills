import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Fault injection on rename: the staged directory cannot be moved in (failStage) and,
// optionally, the old directory cannot be moved back (failRestore).
const state = vi.hoisted(() => ({ failStage: false, failRestore: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const rename = async (a: string, b: string): Promise<void> => {
    if (state.failStage && /[\\/]\.tmp[\\/]sync-[^\\/]+[\\/]new-\d+$/.test(a)) {
      throw Object.assign(new Error("EPERM: fake stage rename"), { code: "EPERM" });
    }
    if (state.failRestore && /[\\/]old-\d+[\\/]\d+$/.test(a)) {
      throw Object.assign(new Error("EPERM: fake restore"), { code: "EPERM" });
    }
    return real.rename(a, b);
  };
  return { ...real, rename, default: { ...real, rename } };
});

const { runSync } = await import("../scripts/sync.js");
import type { ManifestEntry } from "../scripts/sync.js";

const REG = "https://example.test/registry.json";
const reg = [
  {
    pathSlug: "alice/x",
    name: "x",
    rawUrl: "https://raw.githubusercontent.com/Alice/Skills/main/skills/x/SKILL.md",
    files: ["ARTICLE.md"],
  },
];

let root = "";
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mvskills-swap-"));
});
afterEach(async () => {
  state.failStage = false;
  state.failRestore = false;
  await rm(root, { recursive: true, force: true });
});

const run = (version: string) =>
  runSync({
    root,
    registryUrl: REG,
    today: "2026-11-06",
    fetchText: async (u) => (u === REG ? JSON.stringify({ registry: reg }) : `${version} ${u.split("/").pop()}\n`),
    repoInfo: async () => ({ commit: "a".repeat(40), license: "MIT", licenseFiles: {} }),
  });

const manifest = async (): Promise<ManifestEntry[]> =>
  JSON.parse(await readFile(path.join(root, "runtime/manifest.json"), "utf8")) as ManifestEntry[];

const sha = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;

it("single fault: the stage rename fails and the old directory is restored", async () => {
  await run("v1");
  state.failStage = true;
  const report = await run("v2");
  expect(report.stale).toEqual(["alice/x"]);
  const [rec] = await manifest();
  expect(rec?.status).toBe("stale");
  expect(rec?.failure).toBe("error: EPERM: fake stage rename");
  expect(rec?.files["SKILL.md"]).toBe(sha("v1 SKILL.md\n"));
  expect(await readFile(path.join(root, "runtime/catalog/alice/x/SKILL.md"), "utf8")).toBe("v1 SKILL.md\n");
  expect(await readdir(path.join(root, ".tmp"))).toEqual([]);
});

it("double fault: the record turns missing and the trash with the old files is kept and named", async () => {
  await run("v1");
  state.failStage = true;
  state.failRestore = true;
  const report = await run("v2");
  expect(report.missing).toEqual(["alice/x"]);
  expect(report.stale).toEqual([]);
  const [rec] = await manifest();
  expect(rec).toMatchObject({ status: "missing", files: {} });
  const where = /old files left in (\.tmp\/sync-[^/]+\/old-\d+)$/.exec(rec?.failure ?? "")?.[1];
  expect(where).toBeDefined();
  expect(rec?.failure).not.toContain(root.replaceAll("\\", "/"));
  // The only copy of the old files is still on disk where the failure says.
  const kept = path.join(root, ...(where ?? "").split("/"), "0");
  expect(await readFile(path.join(kept, "SKILL.md"), "utf8")).toBe("v1 SKILL.md\n");
  expect(await readFile(path.join(kept, "ARTICLE.md"), "utf8")).toBe("v1 ARTICLE.md\n");
  expect(await readFile(path.join(root, "reports/2026-11-06-sync.md"), "utf8")).toContain("old files left in .tmp/sync-");
});
