// Signed-in checks against a deployed preview: the security gates, then one room driven through the UI and the Friday
// replay. The steps share one room and run in order (playwright.config.ts).
import { expect, request, test, type APIRequestContext } from "@playwright/test";
import { STATE } from "./global-setup.ts";
import { newPasskey } from "../test/webauthn.ts";
import { e2eKey, ensureRegistered, withPasskey } from "./passkey.ts";
import { preview } from "./preview.ts";

const ROOM_NAME = `E2E ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
// The replay's agent steps are paced by RoomDO's rate limit, so ~20 s is the floor at any speed.
const FIXTURE_SPEED = 600;
const unminted = () => crypto.randomUUID();
/** A screenshot of `target` printed to the job log as one base64 JPEG line, since the workflow keeps no artifacts: UI
 *  changes are checked on a preview with screenshots, which Claude reads back from the run's log. */
const logShot = async (name: string, target: { screenshot(o: { type: "jpeg"; quality: number }): Promise<Buffer> }) =>
  console.log(`E2E-SCREENSHOT ${name} ${(await target.screenshot({ type: "jpeg", quality: 70 })).toString("base64")}`);

let api: APIRequestContext;
let room = "";

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  const { baseURL, headers } = preview();
  // No redirects: a redirect to another host would carry the CF-Access-* headers with it.
  api = await request.newContext({ baseURL, extraHTTPHeaders: headers, maxRedirects: 0 });
});
test.afterAll(async () => { await api.dispose(); });

test("health answers, and /me names the service token's member", async () => {
  expect(await (await api.get("/health")).text()).toBe("ok");
  const me = await api.get("/me");
  expect(me.status()).toBe(200);
  expect((await me.json()).principal).toMatch(/^user:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("Access refuses a request with no credentials", async () => {
  const anon = await request.newContext({ baseURL: preview().baseURL, storageState: { cookies: [], origins: [] }, maxRedirects: 0 });
  try {
    const res = await anon.get("/me");
    // Access answers a login redirect or 403; the Worker's own refusal would be 401. Never the principal.
    expect([302, 401, 403]).toContain(res.status());
  } finally {
    await anon.dispose();
  }
});

test("the Worker refuses cross-origin writes and answers unknown rooms like non-member ones", async () => {
  expect((await api.post("/rooms", { headers: { Origin: "https://evil.example" }, data: {} })).status()).toBe(403);
  expect((await api.post(`/rooms/${unminted()}/fixture`)).status()).toBe(403);
  expect((await api.get(`/rooms/${unminted()}/verify`)).status()).toBe(403);
  expect((await api.get("/rooms/not-a-room/verify")).status()).toBe(400);
});

test("a member creates a room and posts in it", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "No room open" })).toBeVisible();
  await page.getByLabel("New room name").fill(ROOM_NAME);
  await page.getByRole("button", { name: "Create room" }).click();
  await page.waitForURL(/\?room=[0-9a-f-]{36}$/);
  room = new URL(page.url()).searchParams.get("room")!;
  const thread = page.getByRole("region", { name: `Conversation in ${ROOM_NAME}` });
  await expect(thread).toBeVisible();
  await expect(page.getByText(/Connecting…|Reconnecting…/)).toHaveCount(0);
  const text = `hello from e2e ${Date.now()}`;
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.getByLabel("Message", { exact: true }).press("Enter");
  await expect(thread.getByText(text)).toBeVisible();
  // The echo latency readout only shows under ?debug=1 (issue #59), and counts this page load's own sends.
  await page.goto(`/?room=${room}&debug=1`);
  // A send is timed only once the socket is live.
  await expect(page.getByRole("region", { name: `Conversation in ${ROOM_NAME}` })).toBeVisible();
  await expect(page.getByText(/Connecting…|Reconnecting…/)).toHaveCount(0);
  const again = `echo check ${Date.now()}`;
  await page.getByLabel("Message", { exact: true }).fill(again);
  await page.getByLabel("Message", { exact: true }).press("Enter");
  await expect(page.getByRole("region", { name: `Conversation in ${ROOM_NAME}` }).getByText(again)).toBeVisible();
  await expect(page.getByLabel("Message echo latency")).toContainText("n=1");
});

test("two people edit one doc live: each sees the other's text and caret, and a reload keeps it (issue #86)", async ({ browser, page }) => {
  expect(room).not.toBe("");
  // One service token is one principal, so the two "people" are two browser contexts: two sockets, two Yjs clients.
  await page.goto(`/?room=${room}`);
  await expect(page.getByText(/Connecting…|Reconnecting…/)).toHaveCount(0);
  const title = `E2E notes ${Date.now()}`;
  await page.getByLabel("New doc title").fill(title);
  await page.getByRole("button", { name: "Create doc" }).click();
  await page.waitForURL(/&doc=[0-9a-f-]{36}$/);
  const docUrl = new URL(page.url());
  const editorA = page.getByRole("textbox", { name: `${title}, document` });
  await expect(page.getByRole("region", { name: `Doc: ${title}` }).getByRole("status")).toHaveText("live");

  const other = await browser.newContext({ storageState: STATE, baseURL: docUrl.origin });
  try {
    const b = await other.newPage();
    await b.goto(`${docUrl.pathname}${docUrl.search}`);
    const editorB = b.getByRole("textbox", { name: `${title}, document` });
    await expect(b.getByRole("region", { name: `Doc: ${title}` }).getByRole("status")).toHaveText("live");
    const fromA = `Typed in A ${Date.now()}`;
    await editorA.click();
    await page.keyboard.type(fromA);
    await expect(editorB).toContainText(fromA);
    const fromB = " and B adds this";
    await editorB.click();
    await b.keyboard.press("End");
    await b.keyboard.type(fromB);
    await expect(editorA).toContainText(`${fromA}${fromB}`);
    // B's caret, with its name label, shows in A's editor.
    await expect(editorA.locator(".ProseMirror-yjs-cursor")).toHaveCount(1);
    await expect(page.getByRole("list", { name: "Also in this doc" }).getByRole("listitem")).toHaveCount(1);
    await b.reload();
    await expect(b.getByRole("textbox", { name: `${title}, document` })).toContainText(`${fromA}${fromB}`);
  } finally {
    await other.close();
  }
  const verify = await api.get(`/rooms/${room}/verify`);
  expect((await verify.json()).ok).toBe(true);
});

test("docs live in the work pane's Docs tab, in folders: create, file and move, seen from a second browser (issue #86)", async ({ browser, page }) => {
  expect(room).not.toBe("");
  await page.goto(`/?room=${room}`);
  await expect(page.getByText(/Connecting…|Reconnecting…/)).toHaveCount(0);
  // Docs is the default tab while no agent is picked; the rail lists no docs.
  const tabs = page.getByRole("tablist", { name: "Work" });
  await expect(tabs.getByRole("tab", { name: "Docs" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("navigation", { name: "Workspace" }).getByText(/^Docs/)).toHaveCount(0);
  const docsPanel = page.getByRole("tabpanel", { name: "Docs" });
  const folder = `E2E folder ${Date.now()}`;
  await docsPanel.getByLabel("New folder name").fill(folder);
  await docsPanel.getByRole("button", { name: "Create folder" }).click();
  await docsPanel.getByRole("list", { name: "Folders" }).getByRole("button", { name: folder }).click();
  await page.waitForURL(/[?&]folder=[0-9a-f-]{36}$/);
  const folderId = new URL(page.url()).searchParams.get("folder")!;
  const inside = `E2E filed ${Date.now()}`;
  await docsPanel.getByLabel("New doc title").fill(inside);
  await docsPanel.getByRole("button", { name: "Create doc" }).click();
  await page.waitForURL(new RegExp(`folder=${folderId}&doc=[0-9a-f-]{36}$`));
  await expect(page.getByRole("region", { name: `Doc: ${inside}` }).getByRole("status")).toHaveText("live");
  // The breadcrumb leads back: the folder, then All docs.
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: folder }).click();
  await expect(docsPanel.getByRole("list", { name: `Docs in ${folder}` }).getByRole("button", { name: inside })).toBeVisible();
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "All docs" }).click();
  // The doc the earlier step made is at the top level; move it into the folder.
  const loose = docsPanel.getByRole("list", { name: "Docs" }).getByRole("listitem").first();
  const looseTitle = (await loose.getByRole("button").textContent())!;
  await loose.getByRole("combobox").selectOption({ label: folder });
  await expect(docsPanel.getByRole("list", { name: "Folders" }).getByRole("listitem").filter({ hasText: folder })).toContainText("2 docs");

  const other = await browser.newContext({ storageState: STATE, baseURL: new URL(page.url()).origin });
  try {
    const b = await other.newPage();
    await b.goto(`/?room=${room}&folder=${folderId}`);
    const list = b.getByRole("tabpanel", { name: "Docs" }).getByRole("list", { name: `Docs in ${folder}` });
    await expect(list.getByRole("button", { name: inside })).toBeVisible();
    await expect(list.getByRole("button", { name: looseTitle })).toBeVisible();
    // Arrow keys move between the tabs; Agents shows the run pane.
    await b.getByRole("tab", { name: "Docs" }).focus();
    await b.keyboard.press("ArrowRight");
    await expect(b.getByRole("tab", { name: "Agents" })).toHaveAttribute("aria-selected", "true");
    await expect(b.getByRole("tabpanel", { name: "Agents" })).toContainText("Select an agent");
  } finally {
    await other.close();
  }
  expect((await (await api.get(`/rooms/${room}/verify`)).json()).ok).toBe(true);
});

// Metered: three Workers AI calls per run (the approved mention makes two, the denied one makes one). Llama may answer in
// text instead of calling request_decision; that fails here on purpose, since the tool is what this checks (issue #88).
test("Lark asks before acting: approving its plan gets the result, denying ends the run (issue #88)", async ({ page }) => {
  expect(room).not.toBe("");
  // The token's member brings Lark in as its sponsor, with a fresh grant that lists the tool actions.
  expect((await api.post(`/rooms/${room}/agent`)).status()).toBe(204);
  await page.goto(`/?room=${room}`);
  const thread = page.getByRole("region", { name: `Conversation in ${ROOM_NAME}` });
  await expect(page.getByText(/Connecting…|Reconnecting…/)).toHaveCount(0);
  const lark = thread.getByRole("listitem", { name: /^Decision: lark wants to /i });
  const say = async (text: string) => {
    await page.getByLabel("Message", { exact: true }).fill(text);
    await page.getByLabel("Message", { exact: true }).press("Enter");
    await expect(thread.getByText(text)).toBeVisible();
  };
  const replies = thread.locator("li.card-agent");

  await say("@lark check with me first before you do anything, then write a two-line poem about tea.");
  await expect(lark).toHaveCount(1, { timeout: 60_000 });
  // The plan is Lark's first reply, posted before the decision.
  await expect(replies).toHaveCount(1);
  await lark.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(lark.getByText(/^Approved by /)).toBeVisible();
  // Approval resumes the same run: Lark carries the plan out in a second reply.
  await expect(replies).toHaveCount(2, { timeout: 60_000 });

  await say("@lark check with me first before you do anything, then list three kinds of tea.");
  await expect(lark).toHaveCount(2, { timeout: 60_000 });
  await expect(replies).toHaveCount(3);
  const second = lark.nth(1);
  await second.getByRole("button", { name: "Deny" }).click();
  await expect(second.getByText(/^Denied by /)).toBeVisible();
  // A denial ends the run with no second model call, so no further reply comes.
  await page.waitForTimeout(5_000);
  await expect(replies).toHaveCount(3);
  await expect(page.getByRole("button", { name: /, waiting on you$/ })).toHaveCount(0);
  expect((await (await api.get(`/rooms/${room}/verify`)).json()).ok).toBe(true);
});

test("the Friday replay brings in five agents, and two wait on the member's decision", async ({ page }) => {
  expect(room).not.toBe("");
  expect((await api.post(`/rooms/${room}/fixture?speed=0`)).status()).toBe(400);
  const started = await api.post(`/rooms/${room}/fixture?speed=${FIXTURE_SPEED}`);
  expect(started.status(), await started.text()).toBe(202);
  await page.goto(`/?room=${room}`);
  // Five replay agents, plus Lark from the case above.
  await expect(page.getByRole("heading", { name: "Agents · 6" })).toBeVisible({ timeout: 30_000 });
  // Kestrel and Thrush end the scenario on a decision.request their sponsor (the replay's starter) must answer.
  await expect(page.getByRole("button", { name: /, waiting on you$/ })).toHaveCount(2, { timeout: 90_000 });
});

test("the sponsor approves a tier 2 decision with their passkey and the typed action, and denies a tier 0 one", async ({ page }) => {
  expect(room).not.toBe("");
  const secret = process.env["E2E_ACCESS_CLIENT_SECRET"]!;
  await ensureRegistered(preview(), secret);
  await withPasskey(page, secret);
  await page.goto(`/?room=${room}`);
  await expect(page.getByRole("heading", { name: "Passkeys" })).toBeVisible();
  const thread = page.getByRole("region", { name: `Conversation in ${ROOM_NAME}` });
  // Live rooms name agents by id (live.ts), so match either case. Kestrel's form.publish is reversible and reaches one
  // (tier 0); Thrush's mail.send reaches 40 and can't be undone (tier 2).
  const kestrel = thread.getByRole("listitem", { name: /^Decision: kestrel wants to /i });
  const thrush = thread.getByRole("listitem", { name: /^Decision: thrush wants to /i });
  // Tier 2 approval waits on its typed action, then asks for the passkey (#84); Deny stays live.
  const approve = thrush.getByRole("button", { name: "Approve with passkey" });
  await expect(approve).toBeDisabled();
  await thrush.getByRole("textbox").fill("mail.send");
  await approve.click();
  await expect(thrush.getByText(/^Approved by /)).toBeVisible();
  await kestrel.getByRole("button", { name: "Deny" }).click();
  await expect(kestrel.getByText(/^Denied by /)).toBeVisible();
  await expect(page.getByRole("button", { name: /, waiting on you$/ })).toHaveCount(0);
  // The room logged the approval as stepped up; the verify route reads the same log.
  expect((await (await api.get(`/rooms/${room}/verify`)).json()).ok).toBe(true);
});

test("the member replaces their recovery code, adds and removes a passkey, and recovers onto the suite's key (issue #110)", async ({ page }) => {
  const secret = process.env["E2E_ACCESS_CLIENT_SECRET"]!;
  const p = preview();
  await ensureRegistered(p, secret);
  const k = await e2eKey(secret);
  const suite = await newPasskey({ keys: k.keys, rawId: k.rawId });
  // No cookies: Access signs this context in now, so a recovery sees a sign-in from the last few minutes.
  const fresh = await request.newContext({ baseURL: p.baseURL, extraHTTPHeaders: { ...p.headers, Origin: p.baseURL }, storageState: { cookies: [], origins: [] }, maxRedirects: 0 });
  try {
    const confirmed = async (body: unknown) => {
      const o = await fresh.post("/passkeys/confirm", { data: body });
      expect(o.status(), await o.text()).toBe(200);
      return suite.assert(((await o.json()) as { authentication: never }).authentication, p.baseURL);
    };
    const made = await fresh.post("/passkeys/recovery-code", { data: { assertion: await confirmed({ purpose: "code" }) } });
    expect([made.status(), made.headers()["cache-control"]]).toEqual([201, "no-store"]);
    const code = ((await made.json()) as { recovery_code: string }).recovery_code;

    const extra = await newPasskey();
    const o = (await (await fresh.post("/passkeys/options")).json()) as { registration: never; authentication: never };
    const added = await fresh.post("/passkeys", { data: { registration: await extra.register(o.registration, p.baseURL), assertion: await suite.assert(o.authentication, p.baseURL) } });
    expect([added.status(), ((await added.json()) as { recovery_code: unknown }).recovery_code]).toEqual([201, null]);
    expect((await fresh.post("/passkeys/remove", { data: { id: extra.id, assertion: await confirmed({ purpose: "remove", id: extra.id }) } })).status()).toBe(204);

    // Recoveries are limited per hour (RECOVERY_RATE); a burst of e2e runs can use them up, which is the limit working.
    const limited = await fresh.post("/passkeys/recover/options");
    if (limited.status() === 409 && (await limited.text()) === "recovery_limit") {
      test.info().annotations.push({ type: "skipped", description: "recovery limit reached on this preview; recovery not exercised" });
      return;
    }
    const recover = async (typed: string) => {
      const ro = await fresh.post("/passkeys/recover/options");
      expect(ro.status(), await ro.text()).toBe(200);
      const registration = await suite.register(((await ro.json()) as { registration: never }).registration, p.baseURL);
      return fresh.post("/passkeys/recover", { data: { code: typed, registration } });
    };
    const back = await recover(code);
    expect(back.status(), await back.text()).toBe(201);
    expect(await back.json()).toMatchObject({ id: k.id, removed: 1 });
    // The spent code is refused, unless that recovery used up the hour's last one, when the limit answers first.
    const again = await fresh.post("/passkeys/recover/options");
    const refusal = again.status() === 409 ? await again.text() : null;
    if (refusal === "recovery_limit") {
      test.info().annotations.push({ type: "skipped", description: "recovery limit reached by this run's recovery; spent-code check not exercised" });
    } else {
      expect(again.status(), refusal ?? "").toBe(200);
      const registration = await suite.register(((await again.json()) as { registration: never }).registration, p.baseURL);
      expect(await (await fresh.post("/passkeys/recover", { data: { code, registration } })).text()).toBe("wrong_code");
    }
    expect(await (await fresh.get("/passkeys")).json()).toMatchObject({ passkeys: [{ id: k.id }], recovery_code: true });
  } finally {
    await fresh.dispose();
  }
  // The rail reads the same state: one passkey, the nudge for a second, and a saved code.
  await page.goto("/");
  await expect(page.getByText("1 added.")).toBeVisible();
  await expect(page.getByText(/^Add a second one on another device/)).toBeVisible();
  await expect(page.getByText(/^Recovery code saved/)).toBeVisible();
});

test("the room's log verifies, and only the starter stops the replay", async () => {
  const verify = await api.get(`/rooms/${room}/verify`);
  expect(verify.status()).toBe(200);
  const report = await verify.json();
  expect(report.ok, JSON.stringify(report.break)).toBe(true);
  expect((await api.delete(`/rooms/${room}/fixture`)).status()).toBe(204);
  expect((await api.delete(`/rooms/${room}/fixture`)).status()).toBe(409);
});

test("an agent's doc edit arrives as tracked changes: accepted it lands, rejected or stale it doesn't (issue #87)", async ({ page }) => {
  expect(room).not.toBe("");
  await page.goto(`/?room=${room}`);
  await expect(page.getByText(/Connecting…|Reconnecting…/)).toHaveCount(0);
  await page.getByRole("tab", { name: "Docs" }).click();
  const docsPanel = page.getByRole("tabpanel", { name: "Docs" });
  const title = `E2E proposals ${Date.now()}`;
  await docsPanel.getByLabel("New doc title").fill(title);
  await docsPanel.getByRole("button", { name: "Create doc" }).click();
  await page.waitForURL(/doc=[0-9a-f-]{36}$/);
  const doc = new URL(page.url()).searchParams.get("doc")!;
  const pane = page.getByRole("region", { name: `Doc: ${title}` });
  await expect(pane.getByRole("status").first()).toHaveText("live");
  const editor = page.getByRole("textbox", { name: `${title}, document` });
  await editor.click();
  await page.keyboard.type("Ship the draft on Friday.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Keep this line as it is.");
  /** Quill proposes find -> replace; retried while the typed text is still on its way to the DocDO. */
  const propose = async (find: string, replace: string) => {
    for (let i = 0; ; i++) {
      const res = await api.post(`/rooms/${room}/fixture/proposal`, { data: { doc, find, replace } });
      if (res.status() === 202) return (await res.json()).decision as string;
      expect(i < 10 && res.status() === 409, await res.text()).toBe(true);
      await page.waitForTimeout(300);
    }
  };
  const suggestions = pane.getByRole("list", { name: "Suggested edits" });
  const item = (name = /quill/i) => suggestions.getByRole("listitem", { name: new RegExp(`Suggested edit from ${name.source}`, "i") });

  // Accept: the struck-through text and its replacement show in the doc, then the doc changes.
  await propose("draft", "final plan");
  await expect(item()).toContainText("suggests replacing draft with final plan.");
  await expect(editor.locator(".suggest-del")).toHaveText("draft");
  await expect(editor.locator("ins.suggest-ins")).toHaveText("final plan");
  await logShot("proposal-tracked", pane);
  await item().getByRole("button", { name: "Accept" }).click();
  await expect(editor).toContainText("Ship the final plan on Friday.");
  await expect(suggestions).toHaveCount(0);
  await expect(editor.locator(".suggest-del, .suggest-ins")).toHaveCount(0);

  // Reject: the decision is denied and the doc stays as it was.
  await propose("Keep this line", "Change this line");
  await expect(item()).toBeVisible();
  await item().getByRole("button", { name: "Reject" }).click();
  await expect(suggestions).toHaveCount(0);
  await expect(editor).toContainText("Keep this line as it is.");
  await expect(editor).not.toContainText("Change this line");

  // Stale: once a person edits that paragraph, the room rejects the suggestion on its own and the doc keeps the edit.
  await propose("as it is", "unchanged");
  await expect(item().getByRole("button", { name: "Accept" })).toBeEnabled();
  // The tracked change splits the paragraph's text across elements, so click the paragraph itself.
  await editor.locator("p").last().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Edited.");
  await expect(suggestions).toHaveCount(0);
  await expect(editor.locator(".suggest-del, .suggest-ins")).toHaveCount(0);
  await expect(editor).toContainText("Keep this line as it is. Edited.");
  await expect(editor).not.toContainText("unchanged");

  // The decision pane links the doc; the log still verifies.
  expect((await (await api.get(`/rooms/${room}/verify`)).json()).ok).toBe(true);
  expect((await api.post(`/rooms/${room}/fixture/proposal`, { data: { doc, find: "nowhere to be found", replace: "x" } })).status()).toBe(409);
  expect((await api.post(`/rooms/${room}/fixture/proposal`, { data: { doc: "not-a-doc", find: "a", replace: "b" } })).status()).toBe(400);
});

test("Lark proposes an edit to the open doc, and accepting it changes the doc (issue #88)", async ({ page }) => {
  expect(room).not.toBe("");
  // Lark was brought in by the request_decision case above, with a grant that lists the tool actions.
  await page.goto(`/?room=${room}`);
  await expect(page.getByText(/Connecting…|Reconnecting…/)).toHaveCount(0);
  await page.getByRole("tab", { name: "Docs" }).click();
  const docsPanel = page.getByRole("tabpanel", { name: "Docs" });
  const title = `E2E Lark edit ${Date.now()}`;
  await docsPanel.getByLabel("New doc title").fill(title);
  await docsPanel.getByRole("button", { name: "Create doc" }).click();
  await page.waitForURL(/doc=[0-9a-f-]{36}$/);
  const pane = page.getByRole("region", { name: `Doc: ${title}` });
  await expect(pane.getByRole("status").first()).toHaveText("live");
  const editor = page.getByRole("textbox", { name: `${title}, document` });
  await editor.click();
  await page.keyboard.type("Ship the draft on Friday.");
  // Let the typed text reach the doc before Lark reads it.
  await page.waitForTimeout(1_500);

  const thread = page.getByRole("region", { name: `Conversation in ${ROOM_NAME}` });
  const text = "@lark in the open doc, replace the word Friday with Monday.";
  await page.getByLabel("Message", { exact: true }).fill(text);
  // The composer says which doc Lark will see.
  await expect(page.locator("#composer-note")).toHaveText(`Lark will see: ${title}`);
  await page.getByLabel("Message", { exact: true }).press("Enter");
  await expect(thread.getByText(text)).toBeVisible();

  const item = pane.getByRole("list", { name: "Suggested edits" }).getByRole("listitem", { name: /Suggested edit from lark/i });
  await expect(item).toBeVisible({ timeout: 60_000 });
  await expect(item).toContainText("Monday");
  await logShot("lark-proposal", pane);
  // In the thread, a doc edit can only be denied or reviewed in the doc; it is accepted where the change shows.
  const card = thread.getByRole("listitem", { name: /^Decision: lark wants to /i }).last();
  await expect(card.getByRole("button", { name: "Review in the doc" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await item.getByRole("button", { name: "Accept" }).click();
  await expect(editor).toContainText("Monday");
  await expect(editor).not.toContainText("Friday");
  // Approved means applied, so Lark confirms with a fixed reply and makes no second model call.
  await expect(thread.locator("li.card-agent").filter({ hasText: "Done. The change you approved is in the doc." })).toHaveCount(1, { timeout: 30_000 });
  expect((await (await api.get(`/rooms/${room}/verify`)).json()).ok).toBe(true);
});
