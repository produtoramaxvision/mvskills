import { describe, expect, it } from "vitest";
import { MAX_EXTERNAL_BYTES, createFileHistory, createRepoInfo, fetchExternalText, fetchText } from "../scripts/github.js";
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
      "repos/O/R": "O/R\tMIT\n",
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
      fullName: "O/R",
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
      "repos/O/R": "O/R\tApache-2.0",
    });
    const info = await createRepoInfo({ run: gh.run, fetchText: async () => null })("O/R", "main");
    expect(info).toMatchObject({ commit: SHA, license: "Apache-2.0", licenseFiles: {}, licenseError: "gh: HTTP 502" });
  });

  it("reports NONE when GitHub detected no license", async () => {
    const gh = fakeGh({ "repos/O/R/commits/main": SHA, "repos/O/R/contents?ref=": "[]", "repos/O/R": "O/R\tNONE\n" });
    const info = await createRepoInfo({ run: gh.run, fetchText: async () => null })("O/R", "main");
    expect(info).toMatchObject({ license: "NONE", licenseFiles: {} });
  });

  it("returns GitHub's canonical spelling of the repository (full_name)", async () => {
    const gh = fakeGh({ "repos/cloudai-x/t/commits/main": SHA, "repos/cloudai-x/t/contents?ref=": "[]", "repos/cloudai-x/t": "CloudAI-X/t\tMIT\n" });
    const info = await createRepoInfo({ run: gh.run, fetchText: async () => null })("cloudai-x/t", "main");
    expect(info?.fullName).toBe("CloudAI-X/t");
    expect(gh.calls.some((c) => c[3]?.includes("full_name"))).toBe(true);
  });

  it("redacts request and user ids from a gh error (real rate-limit wording)", async () => {
    const wording =
      "gh: HTTP 403: API rate limit exceeded for user ID 12345678. If you reach out to GitHub Support for help, please include the request ID 8A3F:1B2C:3D4E5F:6A7B8C:9D0E1F2A and timestamp 2026-11-06 13:15:00 UTC.";
    const gh = fakeGh({ "repos/O/R/commits/main": new GhError("Command failed: gh api ...", `${wording}\n`) });
    await expect(createRepoInfo({ run: gh.run, fetchText: async () => null })("O/R", "main")).rejects.toThrow(
      "gh: HTTP 403: API rate limit exceeded for user ID <id>. If you reach out to GitHub Support for help, please include the request ID <id>.",
    );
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

describe("fetchExternalText", () => {
  const noSleep = async (): Promise<void> => undefined;
  const redirect = (to: string, status = 302): Response => new Response(null, { status, headers: { location: to } });

  it("returns the text, null on 404, and sends redirect: manual with a timeout", async () => {
    let init: RequestInit | undefined;
    const text = await fetchExternalText("https://www.danny.md/a", {
      fetch: async (_u, i) => {
        init = i;
        return resp(200, "page");
      },
      sleep: noSleep,
    });
    expect(text).toBe("page");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(await fetchExternalText("https://www.danny.md/a", { fetch: async () => resp(404), sleep: noSleep })).toBeNull();
  });

  it("refuses a non-https URL before any request", async () => {
    let n = 0;
    await expect(fetchExternalText("http://www.danny.md/a", { fetch: async () => (n++, resp(200)), sleep: noSleep })).rejects.toThrow(/https/);
    expect(n).toBe(0);
  });

  it("follows redirects inside the same host", async () => {
    const answers: Record<string, Response> = {
      "https://www.danny.md/a": redirect("/b"),
      "https://www.danny.md/b": redirect("https://www.danny.md/c", 301),
      "https://www.danny.md/c": resp(200, "end"),
    };
    expect(await fetchExternalText("https://www.danny.md/a", { fetch: async (u) => answers[String(u)]!, sleep: noSleep })).toBe("end");
  });

  it("refuses a redirect to another host, to http, and a redirect loop", async () => {
    await expect(
      fetchExternalText("https://www.danny.md/a", { fetch: async () => redirect("https://evil.example/x"), sleep: noSleep }),
    ).rejects.toThrow(/to evil\.example refused/);
    await expect(
      fetchExternalText("https://www.danny.md/a", { fetch: async () => redirect("http://www.danny.md/x"), sleep: noSleep }),
    ).rejects.toThrow(/refused/);
    await expect(
      fetchExternalText("https://www.danny.md/a", { fetch: async () => redirect("/a"), sleep: noSleep }),
    ).rejects.toThrow(/too many redirects/);
    await expect(
      fetchExternalText("https://www.danny.md/a", { fetch: async () => new Response(null, { status: 302 }), sleep: noSleep }),
    ).rejects.toThrow(/without location/);
  });

  it("refuses a body over 1 MiB, by header or while streaming, and accepts exactly 1 MiB", async () => {
    const big = "a".repeat(MAX_EXTERNAL_BYTES + 1);
    await expect(fetchExternalText("https://www.danny.md/a", { fetch: async () => resp(200, big), sleep: noSleep })).rejects.toThrow(/larger than 1 MiB/);
    const declared = new Response("tiny", { status: 200, headers: { "content-length": String(MAX_EXTERNAL_BYTES + 1) } });
    await expect(fetchExternalText("https://www.danny.md/a", { fetch: async () => declared, sleep: noSleep })).rejects.toThrow(/larger than 1 MiB/);
    const exact = "b".repeat(MAX_EXTERNAL_BYTES);
    expect((await fetchExternalText("https://www.danny.md/a", { fetch: async () => resp(200, exact), sleep: noSleep }))?.length).toBe(MAX_EXTERNAL_BYTES);
  });

  const md = { "content-type": "text/markdown; charset=utf-8" };
  const bytesResp = (b: Uint8Array): Response => new Response(b, { status: 200, headers: md });

  it("accepts only text/markdown and text/plain; a soft-200 HTML page or no type is refused", async () => {
    for (const type of ["text/markdown", "text/plain; charset=utf-8", "TEXT/MARKDOWN;charset=UTF-8"]) {
      const r = new Response("ok", { status: 200, headers: { "content-type": type } });
      expect(await fetchExternalText("https://www.danny.md/a", { fetch: async () => r, sleep: noSleep })).toBe("ok");
    }
    for (const type of ["text/html; charset=utf-8", "application/json", "text/plainish", ""]) {
      const r = new Response("<html></html>", { status: 200, headers: type === "" ? {} : { "content-type": type } });
      if (type === "") r.headers.delete("content-type");
      await expect(fetchExternalText("https://www.danny.md/a", { fetch: async () => r, sleep: noSleep })).rejects.toThrow(/unexpected content-type/);
    }
  });

  it("retries 5xx, keeps a BOM and rejects invalid UTF-8", async () => {
    const answers = [resp(502), bytesResp(new Uint8Array([0xef, 0xbb, 0xbf, 0x68]))];
    expect(await fetchExternalText("https://www.danny.md/a", { fetch: async () => answers.shift()!, sleep: noSleep })).toBe("﻿h");
    await expect(
      fetchExternalText("https://www.danny.md/a", { fetch: async () => bytesResp(new Uint8Array([0xff])), sleep: noSleep }),
    ).rejects.toThrow(/UTF-8/);
  });
});

describe("fileHistory", () => {
  const SHA2 = "b".repeat(40);
  const PARENT = "c".repeat(40);
  const touchKey = `repos/O/R/commits?sha=${SHA}&path=skills/core/SKILL.md&per_page=1`;
  const page = (n: number): string => `repos/O/R/commits/${SHA2}?per_page=100&page=${n}`;
  const parentKey = `repos/O/R/git/commits/${SHA2}`;
  const P = "skills/core/SKILL.md";

  it("returns the last commit touching the path, no move for a deletion, and the parent from git/commits", async () => {
    const gh = fakeGh({ [touchKey]: `${SHA2}\n`, [page(1)]: "2\nremoved\tskills/core/SKILL.md\t\n", [parentKey]: `${PARENT}\n` });
    const out = await createFileHistory({ run: gh.run })("O/R", SHA, P);
    expect(out).toEqual({ lastTouch: SHA2, parent: PARENT, movedTo: null });
    expect(gh.calls[0]).toEqual(["api", touchKey, "--jq", ".[0].sha"]);
    expect(gh.calls[1]?.[1]).toBe(page(1));
    expect(gh.calls[1]?.[3]).toContain(`.filename == "${P}" or .previous_filename == "${P}"`);
    expect(gh.calls[2]).toEqual(["api", parentKey, "--jq", ".parents[0].sha"]);
  });

  it("follows a rename to the new path, paging through a big commit", async () => {
    const gh = fakeGh({
      [touchKey]: SHA2,
      [page(1)]: "100\n",
      [page(2)]: "100\n",
      [page(3)]: "100\nrenamed\tarchive/core/SKILL.md\tskills/core/SKILL.md\n",
      [parentKey]: PARENT,
    });
    const out = await createFileHistory({ run: gh.run })("O/R", SHA, P);
    expect(out).toEqual({ lastTouch: SHA2, parent: PARENT, movedTo: "archive/core/SKILL.md" });
    expect(gh.calls.filter((c) => c[1]?.includes("?per_page=100")).length).toBe(3);
  });

  it("finds a deletion on a late page and stops when the pages run out", async () => {
    const pages: Record<string, string> = { [touchKey]: SHA2, [parentKey]: PARENT };
    for (let n = 1; n <= 4; n++) pages[page(n)] = "100\n";
    pages[page(5)] = "100\nremoved\tskills/core/SKILL.md\t\n";
    const late = fakeGh(pages);
    expect((await createFileHistory({ run: late.run })("O/R", SHA, P))?.movedTo).toBeNull();
    expect(late.calls.filter((c) => c[1]?.includes("?per_page=100")).length).toBe(5);
    const short = fakeGh({ [touchKey]: SHA2, [page(1)]: "3\n", [parentKey]: PARENT });
    expect((await createFileHistory({ run: short.run })("O/R", SHA, P))?.movedTo).toBeNull();
    expect(short.calls.filter((c) => c[1]?.includes("?per_page=100")).length).toBe(1);
  });

  it("ignores a rename whose destination is the path and a copy of it", async () => {
    const gh = fakeGh({
      [touchKey]: SHA2,
      [page(1)]: "2\nrenamed\tskills/core/SKILL.md\told/SKILL.md\nadded\tskills/core/SKILL.md\t\n",
      [parentKey]: PARENT,
    });
    expect((await createFileHistory({ run: gh.run })("O/R", SHA, P))?.movedTo).toBeNull();
  });

  it("is null when the path has no history (jq prints null or nothing) and parent null for a root commit", async () => {
    for (const out of ["null\n", "\n"]) {
      const gh = fakeGh({ "repos/O/R/commits?sha=": out });
      expect(await createFileHistory({ run: gh.run })("O/R", SHA, "a/SKILL.md")).toBeNull();
    }
    const gh = fakeGh({ "repos/O/R/commits?sha=": SHA2, [page(1)]: "1\n", [parentKey]: "null\n" });
    expect(await createFileHistory({ run: gh.run })("O/R", SHA, "a/SKILL.md")).toEqual({ lastTouch: SHA2, parent: null, movedTo: null });
  });

  it("is null on a 404 and rethrows other gh errors with the stderr line", async () => {
    const nf = fakeGh({ "repos/O/R/commits?sha=": notFound });
    expect(await createFileHistory({ run: nf.run })("O/R", SHA, "a/SKILL.md")).toBeNull();
    const bad = fakeGh({ "repos/O/R/commits?sha=": new GhError("Command failed", "gh: HTTP 403: rate limit exceeded") });
    await expect(createFileHistory({ run: bad.run })("O/R", SHA, "a/SKILL.md")).rejects.toThrow("gh: HTTP 403: rate limit exceeded");
  });

  it("keeps dots in the path and refuses unsafe input (no quote can reach the jq string) without calling gh", async () => {
    const ok = fakeGh({ "repos/O/R/commits?sha=": "null" });
    await createFileHistory({ run: ok.run })("O/R", SHA, ".claude/skills/x/SKILL.md");
    expect(ok.calls[0]?.[1]).toContain("path=.claude/skills/x/SKILL.md");
    const none = fakeGh({});
    const fh = createFileHistory({ run: none.run });
    for (const [repo, head, p] of [
      ["{owner}/{repo}", SHA, "a/SKILL.md"],
      ["O/R", "main", "a/SKILL.md"],
      ["O/R", SHA, "../SKILL.md"],
      ["O/R", SHA, "a b/SKILL.md"],
      ["O/R", SHA, 'a"b/SKILL.md'],
    ] as const) {
      await expect(fh(repo, head, p)).rejects.toThrow(/refusing/);
    }
    expect(none.calls).toEqual([]);
  });
});
