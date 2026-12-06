# End-to-end suite (previews)

Playwright checks against a deployed preview, signed in with an Access service token instead of a Google login, so
Claude can run functional tests on every branch and leave only UX and UI judgment to a person.

Run it from GitHub Actions after deploying the branch's preview:

```sh
gh workflow run preview.yml --ref <branch>
gh workflow run e2e.yml --ref <branch> -f url=https://<preview-name>.preview.work.cortech.online
```

or locally, with the token in your shell: `E2E_BASE_URL=… E2E_ACCESS_CLIENT_ID=… E2E_ACCESS_CLIENT_SECRET=… pnpm --filter @workflare/app run e2e`.

## How sign-in works

- The service token sends `CF-Access-Client-Id`/`CF-Access-Client-Secret`. Access answers with a JWT whose `sub` is
  empty and whose `common_name` is the Client ID. `src/access.ts` signs that in as `user:<UUID hashed from the Client
  ID>` only when the Client ID is listed in `ACCESS_SERVICE_TOKENS`.
- `ACCESS_SERVICE_TOKENS` is set under `previews.vars` only. Production's is empty, and `scripts/previews-bindings.mjs`
  fails CI otherwise. The token's Service Auth policy sits on a previews-only Access application, not on production's.
- `preview.ts` refuses any base URL that isn't `https://<name>.preview.work.cortech.online`, so the secret is never sent
  to production.
- Browsers can't put headers on a WebSocket, so `global-setup.ts` signs in once and the browser rides on the
  `CF_Authorization` cookie Access sets for the preview's hostname.

## Fast fixture replay

`POST /rooms/:id/fixture?speed=N` (1 to 1000, previews and dev only) replays the Friday scenario N times faster. RoomDO's
rate limit still paces each agent, so a full replay takes about 20 s at high speed. Drift scores wall-clock minutes, so a
sped-up replay shows no drift; use the default speed 1 to see Rook drift.

## Limits

Each run creates one room as the token's member. A creator may make 10 rooms an hour and 50 in all per preview
(`src/limits.ts`); deleting the preview (`wrangler preview delete <name>`) resets that.

## Passkey

Approving a tier 1+ decision needs a passkey (issue #84). The preview keeps the member's passkeys across runs, so
`passkey.ts` derives one fixed key from the service token's secret: the first run registers it through the API, and each
run loads it into Chromium's virtual authenticator, which answers the app's prompts. If the member already holds some
other passkey, the suite stops and says so; deleting the preview resets it.

The recovery test (issue #110) makes a new recovery code, adds and removes a throwaway second passkey, then recovers
onto the same derived key, so every run ends with the member holding exactly the suite's passkey and a live code. Recoveries
are limited to RECOVERY_RATE an hour per person, so a burst of runs on one preview skips the recovery step (noted on
the test) rather than failing.
