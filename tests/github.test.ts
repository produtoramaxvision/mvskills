import { describe, expect, it } from "vitest";
import { createRepoInfo, fetchText } from "../scripts/github.js";
import type { GhRunner } from "../scripts/github.js";

const SHA = "a".repeat(40);

class GhError extends Error {
  constructor(
    message: string,
    public stderr: string,
  ) {
    super(message);
  }
}

type Answers = Record<string, string | Error>;

/** Fake `gh`: answers keyed by the first endpoint prefix; records every call. */
function fakeGh(answers: Answers): { run: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: GhRunner = async (args) => {
    calls.push(args);
    const endpoint = args[1] ?? "";
    const key = Object.keys(answers).filter((k) => endpoint.startsWith(k)).sort((x, y) => y.length - x.length)[0];
    if (key === undefined) throw new Error(`unexpected gh call ${args.join(" ")}`);
    const a = answers[key]!;
    if (a instanceof Error) throw a;
    return { stdout: a };
  };
  return { run, calls };
}

const notFound = new GhError("Command failed", "gh: Not Found (HTTP 404)");
const noCommit = new GhError("Command failed", `gh: No commit found for SHA: nope (HTTP 422)`);

describe("repoInfo", () => {
  it("returns the commit of the named branch, the license id and the root license files", async () => {
    const gh = fakeGh({
      "repos/O/R/commits/main": `${SHA}\n`,
      "repos/O/R/contents?ref=": JSON.stringify(["README.md", "license.md", "LICENSE-MIT", "NOTICE", "COPYING.txt", "licensed.txt", "LICENSE_x", "notes.txt"]),
      "repos/O/R": "MIT\n",
    });
    const urls: string[] = [];
    const info = await createRepoInfo({
      run: gh.run,
      fetchText: async (u) => {
        urls.push(u);
        return `text of ${u.split("/").pop()}`;
      },
    })("O/R", "main");
    expect(info).toEqual({
      commit: SHA,
      license: "MIT",
      licenseFiles: {
        "license.md": "text of license.md",
        "LICENSE-MIT": "text of LICENSE-MIT",
        NOTICE: "text of NOTICE",
        "COPYING.txt": "text of COPYING.txt",
        LICENSE_x: "text of LICENSE_x",
      },
    });
    expect(urls.every((u) => u.startsWith(`https://raw.githubusercontent.com/O/R/${SHA}/`))).toBe(true);
    expect(gh.calls[0]).toEqual(["api", "repos/O/R/commits/main", "--jq", ".sha"]);
    expect(gh.calls.some((c) => c[1] === `repos/O/R/contents?ref=${SHA}`)).toBe(true);
  });

  it("returns null when GitHub answers 404 for the repository", async () => {
    const gh = fakeGh({ "repos/O/R/commits/main": notFound });
    expect(await createRepoInfo({ run: gh.run, fetchText: async () => null })("O/R", "main")).toBeNull();
  });

  it("returns null for an unknown branch (real gh stderr: No commit found, HTTP 422)", async () => {
    const gh = fakeGh({ "repos/O/R/commits/nope": noCommit });
    expect(await createRepoInfo({ run: gh.run, fetchText: async () => null })("O/R", "nope")).toBeNull();
  });

  it("rethrows other gh failures (gh missing, logged out, rate limit)", async () => {
    const gh = fakeGh({ "repos/O/R/commits/main": Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }) });
    await expect(createRepoInfo({ run: gh.run, fetchText: async () => null })("O/R", "main")).rejects.toThrow(/ENOENT/);
    const gh2 = fakeGh({ "repos/O/R/commits/main": new GhError("Command failed", "gh: HTTP 401: Bad credentials") });
    await expect(createRepoInfo({ run: gh2.run, fetchText: async () => null })("O/R", "main")).rejects.toThrow("gh: HTTP 401: Bad credentials");
  });

  it("rethrows the first stderr line of gh, not the command line", async () => {
    const err = new GhError("Command failed: gh api repos/O/R/commits/main --jq .sha", "\nTo get started with GitHub CLI, please run:  gh auth login\nOr set GH_TOKEN\n");
    const gh = fakeGh({ "repos/O/R/commits/main": err });
    await expect(createRepoInfo({ run: gh.run, fetchText: async () => null })("O/R", "main")).rejects.toThrow(
      /^To get started with GitHub CLI, please run:  gh auth login$/,
    );
  });

  it("a license lookup failure keeps the commit and says so", async () => {
    const gh = fakeGh({
      "repos/O/R/commits/main": SHA,
      "repos/O/R/contents?ref=": new GhError("Command failed", "gh: HTTP 502"),
      "repos/O/R": "Apache-2.0",
    });
    const info = await createRepoInfo({ run: gh.run, fetchText: async () => null })("O/R", "main");
    expect(info).toMatchObject({ commit: SHA, license: "Apache-2.0", licenseFiles: {}, licenseError: "gh: HTTP 502" });
  });

  it("reports NONE when GitHub detected no license", async () => {
    const gh = fakeGh({ "repos/O/R/commits/main": SHA, "repos/O/R/contents?ref=": "[]", "repos/O/R": "NONE\n" });
    const info = await createRepoInfo({ run: gh.run, fetchText: async () => null })("O/R", "main");
    expect(info).toMatchObject({ license: "NONE", licenseFiles: {} });
  });

  it("never sends a template or unsafe repo or branch to gh", async () => {
    const gh = fakeGh({});
    const ri = createRepoInfo({ run: gh.run, fetchText: async () => null });
    for (const [repo, branch] of [
      ["{owner}/{repo}", "main"],
      ["O/R", "a b"],
      ["O/R/extra", "main"],
      ["-x/R", "main"],
      ["O/..", "main"],
    ] as const) {
      await expect(ri(repo, branch)).rejects.toThrow(/refusing/);
    }
    expect(gh.calls).toEqual([]);
  });
});

function resp(status: number, body: ConstructorParameters<typeof Response>[0] = ""): Response {
  return new Response(body, { status });
}

describe("fetchText", () => {
  const noSleep = async (): Promise<void> => undefined;

  it("returns null on 404 and the text on 200, passing a timeout signal", async () => {
    let signal: AbortSignal | null | undefined;
    const ok = await fetchText("https://x/y", {
      fetch: async (_u, init) => {
        signal = init?.signal;
        return resp(200, "hello");
      },
      sleep: noSleep,
    });
    expect(ok).toBe("hello");
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(await fetchText("https://x/y", { fetch: async () => resp(404), sleep: noSleep })).toBeNull();
  });

  it("retries 429 and 5xx with doubling backoff, then succeeds", async () => {
    const answers = [resp(503), resp(429), resp(200, "finally")];
    const sleeps: number[] = [];
    const text = await fetchText("https://x/y", {
      fetch: async () => answers.shift()!,
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(text).toBe("finally");
    expect(sleeps).toEqual([500, 1000]);
  });

  it("retries a network error and gives up after the retry budget", async () => {
    let calls = 0;
    await expect(
      fetchText("https://x/y", {
        fetch: async () => {
          calls++;
          throw new Error("ECONNRESET");
        },
        sleep: noSleep,
        retries: 2,
      }),
    ).rejects.toThrow(/ECONNRESET/);
    expect(calls).toBe(3);
    let n = 0;
    await expect(fetchText("https://x/y", { fetch: async () => (n++, resp(500)), sleep: noSleep, retries: 1 })).rejects.toThrow(/HTTP 500/);
    expect(n).toBe(2);
  });

  it("does not retry a client error such as 403", async () => {
    let n = 0;
    await expect(fetchText("https://x/y", { fetch: async () => (n++, resp(403)), sleep: noSleep })).rejects.toThrow(/HTTP 403/);
    expect(n).toBe(1);
  });

  it("keeps a leading BOM and rejects invalid UTF-8", async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
    expect(await fetchText("https://x/y", { fetch: async () => resp(200, bom), sleep: noSleep })).toBe("﻿hi");
    const bad = new Uint8Array([0x68, 0xff, 0xfe]);
    await expect(fetchText("https://x/y", { fetch: async () => resp(200, bad), sleep: noSleep })).rejects.toThrow(/UTF-8/);
  });
});
