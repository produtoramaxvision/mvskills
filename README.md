# mvskills

Public, pinned, scanned copy of the UI Skills catalog (638 skills from about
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

## License decision

**2026-12-04 (current):** the repository is public. It is the repository that
visitors star to unlock skill downloads on the MaxVision Academy
(https://www.produtoramaxvision.com.br/academy/skills). The owner accepts the
risk of the skills whose source declares no license (`NONE`) or an
unrecognised one (`NOASSERTION`), listed per skill in `runtime/manifest.json`.

- Every skill belongs to its author. Credit and the source commit are in
  `runtime/ATTRIBUTION.md`; each source's LICENSE / NOTICE / COPYING is kept in
  `runtime/licenses/`.
- An author who wants a skill removed can open an issue; it is removed in the
  next sync.

**2026-11-06 (superseded):** internal use only (MVDesign, Claude Code of the
owner). A build installed on a customer's machine keeps only MIT/Apache-2.0
skills and ships each source's LICENSE text, plus NOTICE where the source has
one (spec, section "Distributed builds"); that rule still applies to those
builds.

## Licença (pt-BR)

Este repositório é público e é o que recebe as estrelas que liberam o download
das skills no MaxVision Academy. Cada skill pertence ao seu autor: crédito,
commit de origem e licença ficam em `runtime/ATTRIBUTION.md`,
`runtime/licenses/` e `runtime/manifest.json`. Quem for autor e quiser uma
skill fora do catálogo pode abrir uma issue.

## Layout

- `runtime/`: the only tree consumers vendor (`catalog/`, `licenses/`,
  `manifest.json`, `ATTRIBUTION.md`, `mvskills-mcp.mjs`).
- `upstream/registry.json`: registry snapshot used by the last sync.
- `server/src/`: MCP server source, bundled into `runtime/mvskills-mcp.mjs`.
- `scripts/`: sync, scan and build.
- `reports/`: one report per sync.

Design: `.maxvision/specs/2026-11-06-mvskills-design.md`.

## Sync flow

1. `pnpm sync` downloads the registry, pins each source at the head commit of
   the branch named in each `rawUrl` (not the default branch), downloads the
   skills at that commit, scans and normalizes them, and writes `runtime/` and
   `reports/<date>-sync.md`. It never commits. It refuses, writing nothing, a
   registry that would remove more than 10% of the manifest (override with
   `pnpm sync --allow-mass-removal`). Off-GitHub pages are snapshotted only
   for the hosts in `upstream/external-hosts.json`, which is edited by hand
   through a reviewed pull request.
2. Open a pull request from a branch off `main` with the result and review the
   report. Its sections: added, changed, removed, flagged, missing, stale,
   recovered, archived (removed upstream), moved upstream, external snapshots
   and rejected.
3. After merge, bump the `mvskills` ref in the consumer's lock file and
   rebuild the MVDesign image.

## Consumers

- MVDesign: `mxv/vendor.lock.json` entry `mvskills`, installed at
  `/opt/mvskills`, with a Codex MCP block running `mvskills-mcp.mjs` and an
  OpenDesign Settings stdio entry for the Claude agent. A lock bump needs an
  image rebuild.
- Claude Code (owner's PC): user-scope stdio server running
  `runtime/mvskills-mcp.mjs` from the clean detached worktree
  `../mvskills-live`, created with
  `git worktree add --detach ../mvskills-live origin/main` and updated with
  `git -C ../mvskills-live fetch origin` plus
  `git -C ../mvskills-live switch --detach origin/main`.

## Development

Node 25+ does not bundle corepack, so use `pnpm dlx pnpm@10.33.2 <command>`
(or `npm i -g corepack`, then `corepack pnpm install`). The bundle runs on
Node 24 and later (`engines`: `^24 || >=26`; it also runs on 25).

```
pnpm dlx pnpm@10.33.2 install
pnpm test
pnpm typecheck
pnpm build
pnpm check:dist
```

`pnpm check:dist` compares the rebuilt bundle with the one at `HEAD`.
