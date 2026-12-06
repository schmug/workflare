# workflare

Multi-person, multi-agent workspace on Cloudflare Workers. Agent-maintained; Schmug verifies running output.

- Plan of record (architecture, ADR-1..4, build order, M1 scope and acceptance):
  https://claude.ai/code/artifact/ba61e700-39c3-4dd5-9af3-612a45232537 — a Claude Docs doc; read it with the
  docs connector, never web fetch. ADR-3 was amended 2026-09-25; the doc's schema is authoritative.
- Design source of truth: https://claude.ai/artifact/N8S4iboWtMBiz4oWEG7hhc

## Layout (ADR-1: one pnpm monorepo, one main Worker `wf-app`)
- `apps/workflare` — the `wf-app` Worker: React + Vite assets, Hono API, every DO class. Not created yet (M1).
- `packages/events` — ADR-3 envelope (events + commands tables), Zod schemas, JCS canonical hash.
- `packages/ai`, `packages/fixtures` — AI Gateway routing; the replayable fixture scenario.
- `spikes/` — standalone throwaway harnesses, outside the pnpm workspace. Results are in the plan doc.

## Commands
- `pnpm install`
- `pnpm run ci` — everything CI runs. `.github/workflows/ci.yml` job `ci` is the required check on main;
  add new gates to the `ci` script, not the workflow.

## Invariants
- `actor` is derived server-side (Access JWT or agent sign-in), never taken from the client.
- RoomDO takes the principal from whoever holds a stub (`x-wf-principal`, and the actor argument of
  `create`/`summary`/`addAgent`/`admitAgent`/`grant`/`revokeGrant`/`docLookup`/`passkeysChanged`), and so do FixtureDO (`start`/`stop`) and
  DocDO (`x-wf-principal` on its socket; issue #86). Only files on the allowlist in `scripts/principal-setters.sh`
  (today `apps/workflare/src/index.ts`, `apps/workflare/src/fixture.ts` for the Friday replay, and
  `apps/workflare/src/workspace.ts` for passkey-change notices, issue #110) may do either;
  the script fails CI on any other file under `apps/*/src`.
  A new stub holder that must name a principal goes on that list in the same PR. One that never does stays off it, so
  CI checks it: AgentDO (`apps/workflare/src/agent.ts`, issue #38) signs in as its agent and the Worker admits it.
  DocDO's `readText` hands a doc's text to its caller, so the same script limits it to AgentDO (issue #88), which reads
  only the doc its sponsor's message names and RoomDO checked is the room's.
- An agent's doc edit is a proposal (issue #87): DocDO stages it, RoomDO binds it to the doc.edit decision.request and
  has DocDO apply it only on the sponsor's approval. Only room.ts may call DocDO's bindProposal/applyProposal
  (`scripts/principal-setters.sh`); a held proposal is refused and a stale one is rejected by the room, never merged.
- The log is tamper-evident only up to the latest R2 anchor; don't claim more.
- Event `body` holds ids, pointers and digests only; free text and personal data live in Yjs or R2.
- AI goes through AI Gateway: Workers AI binding, Anthropic by BYOK, OpenRouter. No Claude-subscription
  OAuth anywhere; `scripts/no-subscription-oauth.sh` fails CI on it.
- Generic demo data only; no education-sector specifics.
- Previews come from `wrangler preview`, never through a service binding (service bindings reach production).
- Every sandbox has an owner that destroys it, and that owner is not a DO that might be evicted.

## Process
- Work lands by PR through the `ci` check; conventional commit prefixes.
- After a PR merges, tick each plan-doc milestone "Work items" entry the merged code now satisfies (docs
  connector: `set` `"attrs":{"checked":true}` on its listItem id), and say in the PR which you ticked or that
  none apply. Tick an "Acceptance" entry only after it has been checked against the running app.
- Deploys go through GitHub Actions, never a local wrangler credential. Production: `.github/workflows/deploy.yml`
  deploys main after `ci` passes on the push, so merging is deploying. Preview a branch with
  `gh workflow run preview.yml --ref <branch>`, and check the run with `gh run list --workflow preview.yml`.
  Both use tokens scoped to the wf-app Worker only. Never add inputs or a caller-chosen ref to `deploy.yml`.
- Functional checks are Claude's: after `preview.yml`, run `gh workflow run e2e.yml --ref <branch> -f url=<preview URL>`
  (apps/workflare/e2e) and extend the suite for new behavior. Schmug's "Needs your testing" is for UX and UI judgment only.
  The preview URL is `https://<branch, with each non-alphanumeric run as "-">.preview.work.cortech.online`.
- Merging is automatic. Once a PR is ready (its local Codex pass is clean, e2e passes on its preview, no review thread is
  open, and nothing waits on a Schmug UX/UI call), its thread turns on GitHub auto-merge, squash. GitHub merges it when
  `ci` passes on a head that is up to date with main. The thread stays subscribed: when main moves, it merges main in
  and re-runs e2e on the preview; after the merge it checks the deploy run and ticks the plan doc. A PR that must land
  after another keeps auto-merge off until that one has merged.
- Agents use their own GitHub token, never Schmug's login (issue #71). It is a fine-grained PAT on schmug/workflare
  only: Contents, Pull requests, Issues and Actions read and write; Workflows, Administration, Commit statuses,
  Environments, Secrets and Variables no access. So an agent can push branches, open, auto-merge and squash-merge PRs
  through `ci`, and dispatch preview and e2e, but GitHub rejects any push that changes `.github/workflows/**`.
  It lives in the Mac keychain (service `workflare-agent-gh`) and reaches a session only as `GH_TOKEN` in the
  environment of the process that starts Claude Code; `gh` and git (through `gh auth setup-git`, HTTPS remote) then
  use it. Never print it, write it to a file, or pass it on a command line. A workflow change is Schmug's: open the PR
  without the workflow edit and say what the edit is, and Schmug pushes it with their own login. If merging main
  into a branch is rejected because main changed a workflow, use `gh pr update-branch` (server-side) instead.
- Ask Schmug before any new Cloudflare resource (bucket, secret, Access app, gateway), public URL, or change to the
  deploy workflows or their GitHub environments.
