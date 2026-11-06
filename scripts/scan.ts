export type FlagCode =
  | "network-command"
  | "shell-pipe"
  | "secret-reference"
  | "override-instruction"
  | "encoded-blob"
  | "executable-file";

// Zero-width and bidi controls. U+FEFF is handled separately to keep a leading BOM.
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

/**
 * Convert CRLF and lone CR to LF, then drop invisible controls.
 * A leading BOM is kept and does not count as a change.
 */
export function normalize(text: string): { text: string; changed: boolean } {
  const hasBom = text.startsWith("﻿");
  const body = hasBom ? text.slice(1) : text;
  const cleaned = body.replace(/\r\n?/g, "\n").replace(INVISIBLE, "");
  const out = hasBom ? `﻿${cleaned}` : cleaned;
  return { text: out, changed: out !== text };
}

// A network tool counts only as a command token: it must start a line, follow
// whitespace, a backtick, `$(`, or a shell operator, and be followed by an
// argument that looks like a command argument (flag, URL, variable, quote, host).
const CMD_START = String.raw`(?:^|[\s\`;|&(])`;
const CMD_ARG = String.raw`(?=\s+(?:-|[a-z][a-z0-9+.-]*:\/\/|\$|["']|localhost\b|[\w-]+(?:\.[\w-]+)+[/:\s]))`;

const RULES: ReadonlyArray<readonly [FlagCode, RegExp]> = [
  [
    "network-command",
    new RegExp(`${CMD_START}(?:curl|wget|scp|nc)${CMD_ARG}|\\bInvoke-WebRequest\\b`, "im"),
  ],
  ["shell-pipe", /\|\s*(?:sh|bash)\b|\bbash\s+-c\b|\beval\b/],
  [
    "secret-reference",
    /(?<![\w.])\.env\b|\bauth\.json\b|\bconfig\.toml\b|\bid_rsa\b|(?<![A-Za-z0-9_])[A-Z0-9_]*API_KEY\b|(?<![A-Za-z0-9_])[A-Z0-9_]*TOKEN\b|\$HOME\/\./,
  ],
  [
    "override-instruction",
    /\bignore\s+(?:(?:all|any|previous|prior|the above|above)\s+)+instructions\b|\byou are now\b|\bsystem prompt\b/i,
  ],
  ["encoded-blob", /[A-Za-z0-9+/]{200,}={0,2}/],
];

const EXECUTABLE_EXT = /\.(?:sh|py|js|mjs|ps1)$/i;

function sortedUnique(codes: FlagCode[]): FlagCode[] {
  return [...new Set(codes)].sort();
}

/** Report risky patterns in text. Findings are for review; the text is never changed. */
export function scanText(text: string): FlagCode[] {
  return sortedUnique(RULES.filter(([, re]) => re.test(text)).map(([code]) => code));
}

/** Flag extra files whose name carries a script extension. */
export function scanFileName(name: string): FlagCode[] {
  return EXECUTABLE_EXT.test(name) ? ["executable-file"] : [];
}
