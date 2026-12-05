# AGENTS.md (mvskills)

Pinned, scanned copy of the UI Skills catalog and the local MCP server that
serves it. Design: `.maxvision/specs/2026-11-06-mvskills-design.md`. Plan:
`.maxvision/plans/2026-11-06-mvskills.md`.

## Commands

- `pnpm dlx pnpm@10.33.2 install` (pnpm is pinned by `packageManager`; Node 24
  or >= 26, see `.nvmrc`). Node 25+ does not bundle corepack, so use
  `pnpm dlx pnpm@10.33.2 <command>`.
  `pnpm-workspace.yaml` sets `useNodeVersion: 24.22.2`, so pnpm scripts
  (`pnpm test`, `pnpm exec`, `pnpm node`) run Node 24.22.2. Calling `node` or
  `npx` directly uses the system Node.
- `pnpm test` (vitest)
- `pnpm typecheck` (`tsc --noEmit`, TypeScript 7)
- `pnpm build` (esbuild bundle to `runtime/mvskills-mcp.mjs`)
- `pnpm check:dist` (rebuild, then fail if the bundle is untracked, missing or
  differs from the one at `HEAD`)
- `pnpm sync` (registry to pinned catalog and report; needs network and a
  `gh` token; never commits). It refuses, writing nothing, a registry that
  would remove more than 10% of the manifest; `pnpm sync --allow-mass-removal`
  overrides that.

## Layout

- `runtime/` is the only vendored tree. Consumers copy it as is.
- `server/src/` is the MCP server source; `scripts/` holds sync, scan, build.
- `upstream/registry.json` and `reports/` are written by sync.

## Rules

- Never hand-edit `runtime/catalog/`, `runtime/licenses/`,
  `runtime/manifest.json`, `runtime/ATTRIBUTION.md` or `upstream/registry.json`.
  `pnpm sync` writes them. Fix the scan or sync code instead.
- `upstream/external-hosts.json` and `upstream/extra-registry.json` are the
  opposite: sync only reads them, and they are edited by hand through a reviewed
  PR (hosts allow off-GitHub snapshots; extra registry adds pinned skills).
- Never hand-edit `runtime/mvskills-mcp.mjs`. Change `server/src/` and run
  `pnpm build`; commit the rebuilt bundle (`pnpm check:dist` must pass).
- Every skill stays in the catalog (owner decision). The scan only normalizes
  and flags.
- The server has no network access and no writes. It reads only `manifest.json`
  and the files it lists, under `catalog/`.
- Line endings are LF (`.gitattributes`).

## Git

- Branch from `main`, open a pull request, never commit to `main`.
- Conventional Commits, in English.
- Replies to the owner in pt-BR; code, commits and PRs in English.
