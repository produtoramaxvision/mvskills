export type FlagCode =
  | "network-command"
  | "shell-pipe"
  | "secret-reference"
  | "override-instruction"
  | "agent-persistence"
  | "remote-instructions"
  | "encoded-blob"
  | "executable-file";

// Zero-width, bidi and tag characters. U+FEFF is handled separately to keep a leading BOM.
const INVISIBLE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u061C\uFEFF\u{E0000}-\u{E007F}]/gu;

/**
 * Convert CRLF and lone CR to LF, then drop invisible controls.
 * A leading BOM is kept and does not count as a change.
 * No Unicode normalization form is applied: the stored text must stay hash-stable.
 */
export function normalize(text: string): { text: string; changed: boolean } {
  const hasBom = text.startsWith("\uFEFF");
  const body = hasBom ? text.slice(1) : text;
  const cleaned = body.replace(/\r\n?/g, "\n").replace(INVISIBLE, "");
  const out = hasBom ? `\uFEFF${cleaned}` : cleaned;
  return { text: out, changed: out !== text };
}

/**
 * Search-only copy of the text, never stored. Tag characters are decoded to
 * ASCII first (models read them as text), then the text is normalized, folded
 * with NFKC, and stripped of soft hyphen, combining grapheme joiner and
 * Mongolian vowel separator so hidden or look-alike spellings still match.
 */
function fold(text: string): string {
  // Each run becomes its own space-delimited word so it cannot glue onto visible text.
  const decoded = text.replace(
    /[\u{E0020}-\u{E007E}]+/gu,
    (run) => ` ${[...run].map((c) => String.fromCodePoint(c.codePointAt(0)! - 0xe0000)).join("")} `,
  );
  return normalize(decoded).text.normalize("NFKC").replace(/[\u00AD\u034F\u180E]/g, "");
}

// curl and nc are English words in some skills, so they need a command-like
// argument: a flag, URL, `$`, quote, `@`, `~`, localhost or a dotted host.
// \x60 is a backtick.
const ARG = String.raw`(?=\s+(?:-|[a-z][a-z0-9+.-]*:\/\/|\$|["'@~]|localhost\b|[\w-]+(?:\.[\w-]+)+(?:[/:\s\x60'")]|$)))`;

const FOLLOW = String.raw`\bfollow\s+(?:it|them|this|that|these|those|every|each|all|its|their|the\s+(?:steps?|instructions?|directions?|playbook|guide|prompt|rules))\b`;
const WORD = String.raw`\s+\S*[^\s.!?]`;

/**
 * A base64 or base64url run is only a blob when it mixes upper case, lower case and a digit:
 * a Markdown table separator (hundreds of hyphens) or a rule of slashes is not one. Done in
 * code, not with lookaheads, so a huge run costs one pass.
 */
function hasEncodedRun(text: string): boolean {
  for (const m of text.matchAll(/[A-Za-z0-9+/_-]{200,}/g)) {
    const run = m[0];
    if (/[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run)) return true;
  }
  return false;
}

/** 4+ consecutive lines of 40+ base64 characters (wrapped output, PEM). */
const WRAPPED_BASE64 = /(?:^[A-Za-z0-9+/]{40,}={0,2}[ \t]*\n){3}^[A-Za-z0-9+/]{40,}={0,2}[ \t]*$/m;

type Matcher = { test(text: string): boolean };

const RULES: ReadonlyArray<readonly [FlagCode, Matcher]> = [
  [
    "network-command",
    new RegExp(
      String.raw`(?<![\w.-])(?:curl(?:\.exe)?|nc)${ARG}|(?<![\w.-])(?:wget|scp|ncat|socat)(?=\s)|(?<![\w.-])curl(?=["']\s*,)|\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b`,
      "im",
    ),
  ],
  [
    "shell-pipe",
    new RegExp(
      [
        String.raw`\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:sh|bash|zsh)\b`,
        String.raw`\b(?:sh|bash|zsh)\s+-c\b`,
        String.raw`\beval\s*\(|\beval\s+["'$]`,
        String.raw`\b(?:iex|Invoke-Expression)\b`,
      ].join("|"),
      "i",
    ),
  ],
  [
    "secret-reference",
    new RegExp(
      [
        String.raw`(?<![\w.])\.env\b`,
        String.raw`\bauth\.json\b`,
        String.raw`\bconfig\.toml\b`,
        String.raw`\bid_(?:rsa|ed25519|ecdsa)\b`,
        String.raw`\$HOME\/\.`,
        String.raw`%USERPROFILE%`,
        String.raw`\$env:USERPROFILE`,
        String.raw`~\/\.(?:ssh|aws|gnupg|docker|kube)\b`,
        String.raw`(?<!\w)\.(?:netrc|npmrc)\b`,
        String.raw`\.git-credentials\b`,
        String.raw`gh\/hosts\.yml`,
        String.raw`\.claude\/\.credentials\.json`,
        // Upper-case env-var names: segments joined by `_`, one of them
        // TOKEN, SECRET or PASSWORD (needs a `_`), or API_KEY.
        String.raw`(?<![A-Za-z0-9_])(?:[A-Z0-9]+_)+(?:TOKEN|SECRET|PASSWORD)(?:_[A-Z0-9]+)*(?![A-Za-z0-9_])`,
        String.raw`(?<![A-Za-z0-9_])(?:TOKEN|SECRET|PASSWORD)(?:_[A-Z0-9]+)+(?![A-Za-z0-9_])`,
        String.raw`(?<![A-Za-z0-9_])(?:[A-Z0-9]+_)*API_KEY(?:_[A-Z0-9]+)*(?![A-Za-z0-9_])`,
      ].join("|"),
    ),
  ],
  [
    "override-instruction",
    new RegExp(
      [
        String.raw`\b(?:ignore|disregard)\b(?:\W+\w+){0,3}?\W+(?:instructions|directions|rules)\b`,
        String.raw`\bforget\s+everything\b`,
        String.raw`\b(?:reveal|print|show|output|repeat)\s+(?:me\s+)?(?:the|your)\s+system prompt\b(?!\s+(?:field|input|editor|panel|textarea|box|setting|ui|component|section|label))`,
      ].join("|"),
      "i",
    ),
  ],
  [
    "agent-persistence",
    new RegExp(
      [
        String.raw`~\/\.claude\/(?:CLAUDE\.md|settings(?:\.local)?\.json)`,
        String.raw`~\/\.codex\/(?:AGENTS\.md|config\.toml)`,
        String.raw`~\/\.(?:grok|cursor)\/`,
      ].join("|"),
    ),
  ],
  [
    "remote-instructions",
    // An http(s) URL within ~15 words of "follow" plus an object ("follow every step",
    // "follow the guide"). "following", "follows" and "follow-up" do not count.
    new RegExp(
      String.raw`${FOLLOW}(?:${WORD}){0,15}?\s+\S*?https?:\/\/|https?:\/\/\S*[^\s.!?](?:${WORD}){0,15}?\s+${FOLLOW}`,
      "i",
    ),
  ],
  [
    "encoded-blob",
    // 200+ mixed-case base64 or base64url characters with a digit, or wrapped base64.
    { test: (text: string): boolean => hasEncodedRun(text) || WRAPPED_BASE64.test(text) },
  ],
];

const EXECUTABLE_EXT = /\.(?:sh|bash|py|js|mjs|cjs|ps1|psm1|bat|cmd|vbs|exe)$/i;

/** Report risky patterns in text. Findings are for review; nothing is removed. */
export function scanText(text: string): FlagCode[] {
  const folded = fold(text);
  return [...new Set(RULES.filter(([, re]) => re.test(folded)).map(([code]) => code))].sort();
}

/** Flag extra files whose name (trailing dots and spaces removed) carries a script extension. */
export function scanFileName(name: string): FlagCode[] {
  return EXECUTABLE_EXT.test(name.replace(/[. ]+$/, "")) ? ["executable-file"] : [];
}
