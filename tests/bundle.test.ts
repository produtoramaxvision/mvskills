import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, "fixtures", "runtime");
const BUNDLE = path.join(here, "..", "runtime", "mvskills-mcp.mjs");

describe("built bundle", () => {
  it("imports only allowlisted node modules and has no write or network code", async () => {
    const text = await readFile(BUNDLE, "utf8");
    const allowed = new Set(["node:path", "node:url", "node:process", "node:crypto", "node:fs/promises"]);
    const specs = new Set<string>();
    for (const m of text.matchAll(/^import\b[^\n]*?\bfrom\s+"([^"]+)"/gm)) specs.add(m[1]!);
    for (const m of text.matchAll(/^import\s+"([^"]+)"/gm)) specs.add(m[1]!);
    for (const m of text.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g)) specs.add(m[1]!);
    expect(specs.size).toBeGreaterThan(0);
    expect([...specs].filter((s) => !allowed.has(s))).toEqual([]);
    for (const word of ["writeFile", "appendFile", "node:http", "node:https", "node:net", "child_process"]) {
      expect(text, word).not.toContain(word);
    }
  });

  it("a startup failure names the resolved root on stderr and exits 1", () => {
    const missing = path.join(tmpdir(), "mvskills-no-such-root");
    const r = spawnSync(process.execPath, [BUNDLE], {
      env: { ...process.env, MVSKILLS_ROOT: missing },
      encoding: "utf8",
      input: "",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`manifest.json could not be read (ENOENT) (root: ${path.resolve(missing)})`);
  });

  describe("run from its own directory", () => {
    let dir: string;
    beforeAll(async () => {
      dir = await mkdtemp(path.join(tmpdir(), "mvskills-bundle-"));
      await cp(FIXTURE, dir, { recursive: true });
      await cp(BUNDLE, path.join(dir, "mvskills-mcp.mjs"));
    });
    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const run = async (rootEnv: string | undefined) => {
      const env = { ...(process.env as Record<string, string>) };
      delete env.MVSKILLS_ROOT;
      if (rootEnv !== undefined) env.MVSKILLS_ROOT = rootEnv;
      const c = new Client({ name: "bundle-test", version: "0.0.0" });
      await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(dir, "mvskills-mcp.mjs")], env, cwd: tmpdir(), stderr: "pipe" }));
      try {
        const r = (await c.callTool({ name: "list_skills", arguments: { query: "scroll animation" } })) as unknown as {
          content: Array<{ text: string }>;
        };
        return JSON.parse(r.content[0]!.text) as { source: string; skills: Array<{ pathSlug: string }> };
      } finally {
        await c.close();
      }
    };

    it("defaults MVSKILLS_ROOT to the bundle directory", async () => {
      const out = await run(undefined);
      expect(out.source).toMatch(/^mvskills@[0-9a-f]{12}$/);
      expect(out.skills.map((s) => s.pathSlug)).toEqual(["alice/scroll-reveal"]);
    });

    it("treats an empty MVSKILLS_ROOT as unset", async () => {
      const out = await run("");
      expect(out.skills.map((s) => s.pathSlug)).toEqual(["alice/scroll-reveal"]);
    });
  });
});
