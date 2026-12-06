# workflare

A multi-person, multi-agent workspace on Cloudflare Workers. People and AI agents share **rooms**: a hash-chained, tamper-evident event log per room, live collaborative docs (Yjs), agents that act only through signed, grant-checked commands, decisions that pause an agent until its human sponsor approves, and a drift scorer that flags runs that are busy but producing nothing.

This README is written for coding agents first and people second. It tells you what is true about this repository, what you can run, what you must not break, and what will not work out of the box.

## Status: read this before doing anything

- **Snapshot, not a live project.** This is a public snapshot of a private repository, taken 2026-12-06, with one commit and no history. Development is paused. Issue and PR numbers mentioned in comments (`issue #86`, `PR #7`) refer to the private repository and are not visible here.
- **Not deployable as is.** The Cloudflare Access settings in `apps/workflare/wrangler.jsonc` (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`) are blank on purpose. With them blank, room routes fail closed with 503. To run it for real you need your own Access application, and you would replace `WF_RP_ID` (`work.cortech.online`, the passkey relying-party domain) with your own domain.
- **GitHub Actions are disabled in this repository.** The workflows in `.github/workflows/` are kept as reference. `deploy.yml`, `preview.yml` and `e2e.yml` need secrets and GitHub environments that do not exist here.
- **`CLAUDE.md` is the maintainer's internal working file.** Its invariants are real and apply to you (summarised below). Its process section does not: auto-merge, preview deploys, e2e against `*.preview.work.cortech.online`, the agent GitHub token in a keychain, and ticking items in the plan doc all describe private infrastructure. The plan-of-record and design links in it point to private claude.ai documents you cannot open. Its layout note that `apps/workflare` is "not created yet" is out of date: it exists.

## Verify the repo

Node 22 or later and pnpm 10 (`packageManager` pins `pnpm@10.33.2`; `corepack enable` provides it).

```sh
pnpm install --frozen-lockfile
pnpm run ci
```

`pnpm run ci` is everything CI runs: four policy scripts (below), the script tests, `typecheck` in every package, then `test` in every package. On 2026-12-06 it passed on this exact commit, including 246 tests in the app's Worker suite (about 85 s; they run in the Workers runtime through `@cloudflare/vitest-plugin`). The app suite logs several `uncaught exception` lines such as `Error: bad agent`. Those come from tests that deliberately feed bad input, and they don't mean a failure; check the `Tests … passed` lines.

To work on one package: `pnpm --filter @workflare/<name> run test` (or `typecheck`). Names: `app`, `ai`, `drift`, `events`, `fixtures`, `principals`, `views`.

## See it without Cloudflare

```sh
pnpm --filter @workflare/app exec vite --config web/vite.config.ts --port 5173
# open http://localhost:5173/?demo=friday
```

The `?demo=friday` view replays the "Friday 3:42pm" fixture (`packages/fixtures`) client-side, with the real drift scorer in the loop. It is dev-only (behind `import.meta.env.DEV`) and never reaches a production bundle. Add `&as=<principal>` to view it as another member. `wrangler dev --local` (the `app-local` entry in `.claude/launch.json`) runs the Worker itself, but room routes need Access, so expect 503s there until it is configured.

## Layout

One pnpm monorepo, one main Worker, `wf-app` (ADR-1).

| Path | What it is |
|---|---|
| `apps/workflare/src/index.ts` | Worker entry. Gates routes with Cloudflare Access, mints the principal, overwrites every `x-wf-*` header before forwarding. |
| `apps/workflare/src/room.ts` | `RoomDO`: one room's command → validate → append → broadcast loop (ADR-2, ADR-3). The core. |
| `apps/workflare/src/workspace.ts` | `WorkspaceDO`: mints room ids, holds the membership index the Worker checks before any room is touched; passkeys. |
| `apps/workflare/src/doc.ts`, `proposal.ts` | `DocDO`: one live doc's Yjs state; agent edits arrive as proposals (tracked changes). |
| `apps/workflare/src/agent.ts`, `agent-socket.ts` | `AgentDO`: a real agent on the agents SDK, answering its sponsor's @mentions through AI Gateway. |
| `apps/workflare/src/fixture.ts` | `FixtureDO`: replays the Friday fixture into a room. Dev and preview only (`WF_FIXTURES=1`). |
| `apps/workflare/src/access.ts`, `limits.ts`, `drift.ts` | Access JWT verification; per-client limits; drift scoring on the room's alarm. |
| `apps/workflare/web/` | React front end (Vite), served as the Worker's assets. |
| `apps/workflare/e2e/` | Playwright suite for deployed previews (needs an Access service token). |
| `packages/events` | ADR-3 event and command envelope, Zod schemas, JCS canonical hashing, the hash chain. |
| `packages/principals` | Agent principals, grants and sign-in. Pure. |
| `packages/ai` | All model calls, always through Cloudflare AI Gateway. |
| `packages/drift` | Drift scorer v0. Pure. |
| `packages/views` | View folds for the UI, derived from the event log alone. Pure. |
| `packages/fixtures` | The replayable "Friday 3:42pm" scenario. Generic demo data. |
| `scripts/` | CI policy checks (below) and their tests. |
| `spikes/` | Standalone throwaway harnesses, outside the pnpm workspace. `spike-5-yjs/README.md` records why docs sync the way they do. |

Most source files open with a comment block that states the file's invariants. Read it before editing the file.

## Invariants: do not break these

CI enforces several; the rest are on you.

1. **`actor` is derived server-side**, from the Access JWT or an agent's signed sign-in, never taken from the client.
2. **Only allowlisted files may name a principal** when calling `RoomDO`, `FixtureDO` or `DocDO` (`x-wf-principal`, or the actor argument of the listed methods). The allowlist lives in `scripts/principal-setters.sh`, which fails CI on any other file under `apps/*/src`. Adding a caller that names a principal means adding it to that list in the same change. Only `AgentDO` may call `DocDO.readText`, and only `room.ts` may call `bindProposal` and `applyProposal`.
3. **An agent's doc edit is a proposal.** It is applied only on the sponsor's approval; a held proposal is refused and a stale one rejected, never merged.
4. **Event bodies hold ids, pointers and digests only.** Free text and personal data live in Yjs or R2, never in the hash-chained log.
5. **The log is tamper-evident only up to the latest R2 anchor.** Don't claim more in code, docs or UI.
6. **All AI goes through AI Gateway** (Workers AI binding, Anthropic by BYOK, OpenRouter). No Claude-subscription OAuth anywhere: `scripts/no-subscription-oauth.sh` fails CI on it.
7. **Previews use `wrangler preview`, never a service binding** (service bindings reach production). `scripts/previews-bindings.mjs` checks the `previews` block; `scripts/lint-wrangler.mjs` checks the rest of `wrangler.jsonc`.
8. **Every sandbox has an owner that destroys it**, and that owner is not a Durable Object that might be evicted.
9. **Generic demo data only.**

## Good first tasks

- Configure it for your own account: an Access application (team domain and AUD into `wrangler.jsonc`), your own passkey domain in `WF_RP_ID`, an AI Gateway id in `AIG_GATEWAY_ID`.
- Read `packages/events/src/schema.ts`: it says ADR-3 lists about 46 event kinds and M1 writes only some of them.

## License

MIT. See `LICENSE`.
