# mvskills

Private, pinned, scanned copy of the UI Skills catalog (638 skills from about
135 GitHub repositories), plus a local read-only MCP server that serves it.
It will replace the live remote MCP `https://www.ui-skills.com/mcp` (interim
until MVDesign and Claude Code switch), which reads third-party text from many
repositories without any approval step. Here the text changes only through a
reviewable pull request.

## Attribution

- The catalog index and MCP tool shape come from
  [ibelick/ui-skills](https://github.com/ibelick/ui-skills) (MIT).
- Every skill belongs to its source repository. `runtime/ATTRIBUTION.md` lists
  each source, and `runtime/licenses/` keeps the LICENSE / NOTICE / COPYING
  files found at the root of each source.

## License decision (owner, 2026-11-06)

- Internal use only (MVDesign, Claude Code of the owner). Every skill is kept,
  including those whose source has no detected license; the owner accepts that
  risk.
- The license of each skill is recorded per skill in `runtime/manifest.json`
  (`license`: SPDX id, `NONE` or `NOASSERTION`).
- A build installed on a customer's machine keeps only MIT/Apache-2.0 skills
  and ships each source's LICENSE text, plus NOTICE where the source has one
  (spec, section "Distributed builds").

## Layout

- `runtime/`: the only tree consumers vendor (`catalog/`, `licenses/`,
  `manifest.json`, `ATTRIBUTION.md`, `mvskills-mcp.mjs`).
- `upstream/registry.json`: registry snapshot used by the last sync.
- `server/src/`: MCP server source, bundled into `runtime/mvskills-mcp.mjs`.
- `scripts/`: sync, scan and build.
- `reports/`: one report per sync.

Design: `.maxvision/specs/2026-11-06-mvskills-design.md`.

## Sync flow

1. `pnpm sync` downloads the registry, pins each source at its default-branch
   head commit, downloads the skills at that commit, scans and normalizes them,
   and writes `runtime/` and `reports/<date>-sync.md`. It never commits.
2. Open a pull request from a branch off `main` with the result and review the
   report (added, changed, removed, flagged, missing, stale).
3. After merge, bump the `mvskills` ref in the consumer's lock file and
   rebuild the MVDesign image.

## Consumers

- MVDesign: `mxv/vendor.lock.json` entry `mvskills`, installed at
  `/opt/mvskills`, with a Codex MCP block running `mvskills-mcp.mjs` and an
  OpenDesign Settings stdio entry for the Claude agent. A lock bump needs an
  image rebuild.
- Claude Code (owner's PC): user-scope stdio server running
  `runtime/mvskills-mcp.mjs` from the clean worktree `../mvskills-live` of
  `main`, updated with `git -C ../mvskills-live pull`.

## Development

Corepack is not installed on this machine, so use `pnpm dlx`. Alternative:
`npm i -g corepack`, then `corepack pnpm install`.

```
pnpm dlx pnpm@10.33.2 install
pnpm test
pnpm typecheck
pnpm build
pnpm check:dist
```

`build`, `check:dist` and `sync` work after Tasks 3-4.
