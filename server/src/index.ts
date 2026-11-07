import { realpath } from "node:fs/promises";
import path from "node:path";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";
import { redactIds } from "../../scripts/paths.js";
import {
  loadCatalog,
  missingMessage,
  notices,
  readSkillFile,
  renderSkill,
  resolveSkill,
  searchSkills,
} from "./catalog.js";
import type { Catalog } from "./catalog.js";

declare const __MVSKILLS_VERSION__: string | undefined;
/** Injected by scripts/build.mjs from package.json; the dev (tsx) run has no define. */
const VERSION = typeof __MVSKILLS_VERSION__ === "string" ? __MVSKILLS_VERSION__ : "0.0.0-dev";

const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const fail = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text }] });
const message = (err: unknown): string => redactIds(err instanceof Error ? err.message : String(err));

export function createServer(cat: Catalog): McpServer {
  const server = new McpServer({ name: "mvskills", version: VERSION });

  server.registerTool(
    "list_skills",
    {
      description:
        "Search the pinned UI skills catalog. query: every word must appear in the pathSlug, name or description (case-insensitive). topic: a topic slug. limit: 1-200, default 50.",
      annotations: ANNOTATIONS,
      inputSchema: z.object({
        query: z.string().optional(),
        topic: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
    },
    async ({ query, topic, limit }) => {
      const { skills, total } = searchSkills(cat, { query, topic, limit });
      return ok(JSON.stringify({ source: cat.source, count: skills.length, total, truncated: total > skills.length, skills }));
    },
  );

  server.registerTool(
    "get_skill",
    {
      description:
        "Return the SKILL.md text of one skill. name is a pathSlug (user/name), a slug or a name; an ambiguous name returns the matching pathSlugs.",
      annotations: ANNOTATIONS,
      inputSchema: z.object({ name: z.string().min(1) }),
    },
    async ({ name }) => {
      const res = resolveSkill(cat, name);
      if (!res.ok) return fail(res.error);
      if (res.record.status === "missing") return fail(missingMessage(res.record));
      try {
        return ok(await renderSkill(cat, res.record));
      } catch (err) {
        return fail(message(err));
      }
    },
  );

  server.registerTool(
    "get_skill_file",
    {
      description: "Return one extra file of a skill, by a name listed at the end of get_skill output.",
      annotations: ANNOTATIONS,
      inputSchema: z.object({ name: z.string().min(1), file: z.string() }),
    },
    async ({ name, file }) => {
      const res = resolveSkill(cat, name);
      if (!res.ok) return fail(res.error);
      if (res.record.status === "missing") return fail(missingMessage(res.record));
      if (file === "SKILL.md") return fail("Use get_skill for SKILL.md.");
      try {
        const body = await readSkillFile(cat, res.record, file);
        const notice = notices(res.record);
        return ok(notice ? `${notice}\n\n${body}` : body);
      } catch (err) {
        return fail(message(err));
      }
    },
  );

  return server;
}

const resolveRoot = (): string => path.resolve(process.env.MVSKILLS_ROOT || path.dirname(fileURLToPath(import.meta.url)));

async function main(root: string): Promise<void> {
  const cat = await loadCatalog(root);
  serveStdio(() => createServer(cat), {
    onerror: (err) => process.stderr.write(`mvskills: ${message(err)}\n`),
  });
}

/** True only when this module is the process entrypoint, so importing createServer never grabs stdio. */
async function isEntrypoint(): Promise<boolean> {
  if (!argv[1]) return false;
  try {
    return (await realpath(argv[1])) === (await realpath(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
}

if (await isEntrypoint()) {
  const root = resolveRoot();
  main(root).catch((err: unknown) => {
    process.stderr.write(`mvskills: ${message(err)} (root: ${root})\n`);
    process.exit(1);
  });
}
