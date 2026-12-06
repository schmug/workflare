// RoomDO: one room's command → validate → append → broadcast loop (ADR-2, ADR-3 as amended 2026-09-25).
// Identity arrives from the Worker in x-wf-principal / x-wf-room; the Worker strips any client-sent copies. An agent
// becomes agent:<id> only by signing in on its socket (issue #35), never by a header.
// Invariants:
// - Whoever holds a stub names the principal: fetch trusts x-wf-principal, and create/summary/addAgent/admitAgent/grant/
//   revokeGrant take the actor as an argument. Only the files on the allowlist in scripts/principal-setters.sh may set that header
//   or call those RPCs; today that is index.ts, and fixture.ts for the Friday replay's sponsor (issue #36), and
//   `pnpm run ci` fails on any other file under apps/*/src that does (issue #47, option A). A new stub holder is added
//   there, as a reviewed diff.
// - Appends run one at a time through `queue`, so reading the head, sealing and writing never interleave.
// - Each command's commands row, message text and events commit in one transactionSync, then broadcast.
// - Catch-up splits at `until`, the head seq when the socket was accepted: catch-up pages cover (after, until],
//   broadcasts cover everything later. `until` is read with no await before acceptWebSocket, so no append can
//   land between the two; the first page goes out in the same synchronous block, ahead of any live event.
// - Catch-up is paged (CATCHUP_PAGE): a {t:"more",after,until} frame follows a page that stopped short of
//   `until`, and the client asks for the next page with {t:"catchup",after:<last seq it received>}.
// - Limits are per principal, across all of that principal's connections to this room (issue #11). Every frame, of
//   any type, counts against one RateWindow of RATE_LIMIT + CATCHUP_RATE before it is parsed; then commands count
//   against RATE_LIMIT and {t:"catchup"} requests against CATCHUP_RATE, so catch-up never spends the command budget
//   (issue #12); a pending agent socket's one frame goes to sign-in instead (issue #35). Over the first two, the socket
//   that sent the frame closes with 1013; over CATCHUP_RATE, the request
//   gets {t:"err",code:"catchup_rate_limited"} and no page, and the socket stays open;
//   every WebSocket connect counts against another (CONNECT_RATE), and over it the upgrade gets 429 before accept,
//   so no page is sent and no row is written. A 429 reaches the browser as a close before open, which the shell's
//   client backs off from. The windows live in memory and reset when the room hibernates or is evicted.
// - Event bodies hold ids and digests only; message text lives in `messages` and rides along as `attach`.
//   command_id is restricted to [A-Za-z0-9_-]{1,64} and a claimed actor is stored only as its digest,
//   so no client-chosen text reaches the hash chain.
// - A bare "ping" frame gets "pong" from the runtime's auto-response; every other frame is a JSON command.
// - The room id is minted by WorkspaceDO (issue #16): create() refuses anything but ROOM_ID, so no client-chosen
//   text becomes room_id or the room.created subject/body. The optional display name is kept in `meta` beside the
//   log, never in an event, so it can be renamed or deleted without breaking the chain.
// - Membership (issue #6): `members` changes only in the transaction that appends room.created + member.joined
//   (create) or member.joined / member.left (member.add / member.remove, creator only; the creator can't be
//   removed). Connect, every frame, every queued command and every broadcast re-check the principal against it;
//   a non-member's socket is closed and nothing is written for it, so a stale gate index, a closing socket or a
//   hibernated one can't act or read for a removed member.
// - Docs (issue #86): doc.create {title} by a user member mints a doc id, creates its DocDO (init), then commits the
//   docs row and doc.created {doc, title_digest} in one transaction; the title stays in `docs` and rides along as
//   attach.title. The DocDO pulls membership from docAccess (in the queue) and a removal pushes revokeMembers to every
//   doc before member.left commits, so a removed member's doc sockets close 1008 first; a doc that can't be reached
//   aborts the removal. A DocDO's compaction pokes docSnapshotted, which reads its snapshot info back and appends
//   doc.snapshotted by system:doc. See doc.ts for the DocDO's side.
// - Folders (issue #86): one level, each doc in at most one folder (doc_folders; no row is the top level). folder.create
//   {name} mints a folder id like a doc's and appends folder.created {folder, name_digest}; folder.rename {folder, name}
//   appends folder.renamed {folder, name_digest}; doc.move {doc, folder|null} appends doc.moved {doc, folder}; doc.create
//   may name a folder, and doc.created then carries it. Any user member may send them, and every folder id must be one
//   this room minted. Each name is free text: it is kept in folder_names under the id of the event that set it, so a
//   catch-up attaches each event's own name (attach.name), and the current one in `folders`. `folders.parent` is
//   always null until folders nest.
// - A repeated command_id is answered from the commands table only for the same principal and cmd_digest.
// - The Worker gate reads WorkspaceDO's copy: revoke there before committing member.left, push the full set after
//   each membership commit, and keep an alarm set as the retry. A revoke that fails aborts the removal.
// - Member stop (issue #50): a user member may send run.stop {reason: "stopped_by_member"} for any running or paused
//   run in the room, unsigned; it appends run.stopped with the member as actor and the run's agent's sponsor, so the
//   sponsor's client can say who stopped it. A stopped or finished run is refused (bad_run_state) and gets no second
//   run.stopped. Every other AGENT_COMMANDS kind stays agent-only.
// - Agent commands (issue #34): only an agent: principal may send the AGENT_COMMANDS kinds, and it may send no
//   other kind (not_for_agents). Each carries
//   auth {grant_id, grant_rev, sig}, an Ed25519 sig by the agent's recorded key over signingPayload(), and must then
//   pass authorize() for its kind in this room on the room clock, have a sponsor who is still a member, pass its
//   kind's strict body schema, and fit its run's state. actor is the socket's principal, sponsor comes from the
//   agent's record, and run is a UUIDv7 minted at run.start; later commands name their run as subject run:<id>, and
//   another agent's run answers as an unknown one. The commands row keeps the auth presented, refused or not.
// - Agents are members, admitted by the server-only addAgent RPC for the user member who sponsors them; grants come
//   from the grant RPC. Removing a member removes the agents they sponsor in the same transaction and revokes every
//   grant the removed principals hold. Their running or paused runs stop in that transaction too (issue #42): one
//   run.stopped {reason: "member_left"} per run, after every member.left and grant.revoked, with the remover as actor
//   and the command's id. Agent and grant rows are never deleted, and an agent's key never changes, so a stored sig
//   re-verifies from its row. Agents stay out of the gate index, since they never pass the Worker.
// - Every grants write appends its event in the same transaction (issue #40): grant.issued {grant, rev, principal,
//   actions, expires_at} or grant.revoked {grant, rev}, subject grant:<id>, actor the issuer, or the remover in a
//   removal. A removal appends every member.left, then one grant.revoked per grant it revokes, expired or not, then
//   its run.stopped events.
// - Agent sign-in (issue #35): x-wf-principal must be a user: principal, since Access mints nothing else. An in-Worker
//   agent opens its socket by stub with x-wf-agent: agent:<id> and no x-wf-principal. That header is a claim, not an
//   identity: it must name a live, admitted agent, it keys the connect window, and the socket starts pending. A pending
//   socket's attachment holds {claim, nonce, issued, after} and no principal, so it survives hibernation and anything
//   that reads a principal fails closed. The room sends {t:"challenge",nonce} (32 random bytes) in the accepting turn.
//   The socket's one frame must be {t:"signin", signin, sig}, verifySignIn over that nonce with the agent's key, within
//   SIGNIN_WINDOW_MS. The nonce is consumed before anything else, whatever the frame; after the verify await the record,
//   membership and socket are checked again. Success, with no await: attach {principal: claim, until: head}, send
//   {t:"signed_in"} and the catch-up page, and from then on the per-principal limits count against agent:<id>. Failure
//   closes with 1008 and writes nothing. A pending socket gets no page or broadcast and can't write.
// - The real agent (issue #38): admitAgent admits an agent and issues its grant in one transaction, and marks it
//   `wake`. After a user's message.posted commits, each wake agent the message @mentions whose sponsor is that user is
//   woken (AgentDO.wake), not awaited, so a slow or failed wake never holds the room; the agent reads the mention from its
//   own catch-up. Its output.emit may carry the reply text, which is kept in `messages` under the command's id and rides
//   along like a message's; the body must then name it reply:<command_id> with the text's digest.
// - A message.post may name the doc open beside it, {text, doc} (issue #88): the doc must be one of this room's, or the
//   post is refused unknown_doc, and message.posted then carries the doc's id, so Lark reads that doc. An id only.
// - Grant renewal (issue #93): a sponsor's applied message.post renews each wake agent they sponsor whose newest grant
//   is theirs, unrevoked, unexpired and within GRANT_RENEW_WITHIN_MS of expiry: a fresh root grant with the same
//   actions and GRANT_TTL_MS is issued under the post's command_id, with the sponsor as actor, in the post's
//   transaction. A fresh grant from the sponsor (this renewal, or a repeat admitAgent) supersedes the agent's other
//   unrevoked grants. With no running or paused run they are revoked in the same transaction (grant.revoked before
//   grant.issued). With an open run they stay live, so the run's commands still authorize however long it lasts, and
//   are listed in `superseded`: the command that ends the agent's last open run revokes them, and revokeGrant on any
//   of the agent's grants during the overlap revokes them and the fresh grant, so revoking either ends the agent's
//   authority. The agent signs each command with the newest grant it has seen. So a grant stays live while its sponsor is active in the room. A
//   lapsed or revoked grant is never renewed here: the sponsor renews it on purpose through POST /rooms/:id/agent,
//   which the client offers once it sees the lapse.
// - Anchoring (ADR-3, issue #51): after the first append since the last anchor, anchor_due is set ANCHOR_MS out; when
//   it is due, the alarm writes {room_id, epoch, seq, hash} of the head to R2 before taking the queue, so a slow or
//   failed write never holds appends (a failure is logged and retried after ANCHOR_RETRY_MS). The key holds epoch and
//   seq, and the write is conditional, so it never overwrites. verify() recomputes the chain against the latest anchor:
//   the log is tamper-evident only up to that anchor. There is no room-close event yet, so nothing anchors at close.
// - The room's one alarm serves these schedules kept in meta, and is set to whichever is due first (issue #37):
//   index_due, the gate index retry after each membership commit, drift_due, the DRIFT_EVAL_MS drift evaluation
//   while any run is running (drift.ts), anchor_due, and decision_due, the earliest pending decision's due_at. A
//   run.start or run.resume starts the drift schedule; an alarm that finds no running run ends it.
// - Grant end (issue #72): a run's agent must keep a live grant. Each drift_due alarm first stops every running or
//   paused run whose agent holds no unexpired, unrevoked grant here: run.stopped {reason: "grant_ended"} by
//   system:grant, after decision.resolved(withdrawn) for a decision it leaves pending. So a run left open when its
//   grant lapses ends within DRIFT_EVAL_MS and stops keeping the alarm alive.
// - Idle end (issue #72): the same alarm then stops every running run with no event from anyone but a system actor
//   for IDLE_RUN_MS: run.stopped {reason: "idle"} by system:drift. An agent that crashed mid-run under a grant that
//   keeps renewing would otherwise hold its run open, and the alarm with it, forever. A paused run is waiting on
//   someone, so it is left alone.
// - Decisions (issue #83): an agent's decision.request pauses its run. It carries `payload` beside its body; the body's
//   payload_digest must equal decisionDigest() over {room, action, subject (run:<id>), payload}, or it is
//   digest_mismatch. The room adds risk_tier (riskTier) and the grant_rev the agent asked under to the event body, so a
//   sponsor's client can name both from the log (issue #85), and keeps the payload, the grant and due_at in
//   `decisions`, outside the chain. due_at is DECISION_TTL_MS out, or the grant's expiry if
//   sooner. Only the run's sponsor may send decision.resolve {decision, outcome, payload_digest, grant_rev}, and it
//   must name the request's digest and grant revision. Every check runs in the queue, so nothing interleaves between
//   it and the commit: the decision is pending and not past due on the room clock, and for an approval the agent's
//   grant still authorizes decision.request at that revision, and a tier 1+ approval passed step-up (below).
//   An approval appends decision.resolved then run.resumed, and wakes the agent if it is a wake agent; it grants
//   nothing. A denial appends decision.resolved then run.stopped {reason: "decision_denied"}. A decision still
//   pending at due_at expires on the alarm: decision.resolved(expired) and run.stopped {reason: "decision_expired"},
//   both by system:decision. A run that ends any other way while its decision waits (the agent's run.stop or
//   run.finish, a member stop, its sponsor leaving) withdraws it: decision.resolved(withdrawn) by the same actor,
//   just before the run's end. The agent can't run.resume past a pending decision (decision_pending). A doc.edit
//   decision whose proposal went stale is rejected by the room (proposalsStale, issue #87): decision.resolved(denied)
//   and run.stopped {reason: "proposal_stale"}, both by system:decision. An approval records its intent in `applying`
//   before its DocDO applies the update, and the commit clears it. If the commit never happens (the room failed after
//   the DocDO answered, or the DocDO's answer was lost), settleApplies, run at the start of every queued task and on
//   apply_due, asks the DocDO (proposalOutcome) and commits the approval, by its resolver, if the update applied, or
//   drops the intent if it didn't. Until then nothing else closes that decision: deny, expiry, stale rejection and any
//   command that would withdraw it wait (decision_applying).
// - Step-up (issue #84): approving tier 1+ needs the sponsor's passkey. stepUpOptions, called by the Worker for the
//   sponsor of a pending tier 1+ decision, stores one `step_ups` row per (sponsor, decision), replaced on each call:
//   a fresh challenge bound to the decision's payload_digest, the origin and RP ID the Worker served it on, and a
//   snapshot of the sponsor's passkeys from WorkspaceDO, so checking an assertion never waits on another DO. The
//   approval's decision.resolve carries step_up {assertion, phrase?}. In the queue, after the command_id replay
//   check, an approval with step_up deletes that row (RETURNING, before any await), so any outcome uses it up and a
//   replayed assertion finds none; the row must be unexpired and name the body's digest, the assertion must come
//   from a snapshotted passkey on that exact origin, not from a cross-origin frame, with user verification, over
//   that challenge. Tier 2 also needs `phrase` to equal the decision's action, checked before the row is used. Then
//   resolveDecision runs as for tier 0, with nothing awaited, and decision.resolved records step_up: "passkey".
//   The assertion and phrase never enter an event. The phrase is a speed bump, not a secret: the page that shows the
//   decision also shows its action, and WebAuthn can't show the person which decision their touch approves.
// - Passkey changes (issue #110): after WorkspaceDO removes a passkey or a recovery replaces them all, its alarm calls
//   passkeysChanged(actor, gen, reset) on every room the index lists the person in, in batches, with retries. It records their passkey generation
//   and drops their open step_ups rows here, so a snapshot naming a passkey they no longer hold dies with it rather than
//   living out STEP_UP_MS, and a step-up opened afterwards from an older snapshot (read before the change, arriving
//   after this call) is refused passkeys_changed. A recovery also
//   appends member.passkeys_reset {member, method: "code", removed}, once per recovery (`passkey_resets`), if the index
//   listed the person here when it happened, even if they have left since. A room that still fails after
//   PASSKEY_NOTICE_ATTEMPTS keeps a stale step-up for at most STEP_UP_MS, and gets no reset notice.
// - Proposals (issue #87): an agent proposes a doc edit as decision.request {action: doc.edit} with payload {doc,
//   update}, where update is the sha256 of a Yjs update the doc's DocDO staged (doc.ts, proposal.ts). In the queue, after
//   the digest check, the doc must be this room's and the DocDO must bind that update to this decision
//   (bindProposal), or the request is refused with its reason. The sponsor's approval, after every other check,
//   asks the DocDO to apply exactly that bound update (applyProposal) before decision.resolved commits; a refusal
//   (proposal_stale, range_held, proposal_mismatch, ...) rejects the decision.resolve and leaves the decision pending,
//   and an unreachable DocDO is doc_unavailable. Deny and expiry never touch the DocDO. Each decision.requested carries
//   its payload as attach.payload (it stays in `decisions`, outside the chain), so members can render the proposal.
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import {
  AGENT_BODIES, Actor, COMMAND_EVENTS, CommandRow, DecisionPayload, DOC_EDIT_ACTION, DOC_ID, DocEditPayload, DocCreateBody, DocMoveBody, DocSnapshotInfo, FolderCreateBody, FolderRenameBody, DecisionResolveBody, EventRow, commandDigest, decisionDigest, verifyChain, isAgentCommand,
  isSafeEd25519Key, jcs, PasskeysResetBody, riskTier, sealEvent, sha256Hex, verifyCommandSig,
  type AgentCommand, type ChainBreak, type DecisionOutcome, type Head, type NewEvent,
} from "@workflare/events";
import { authorize, issueRoot, verifySignIn, type AgentPrincipal, type Grant } from "@workflare/principals";
import { ROOM_ID, uuidv7 } from "./ids.ts";
import { scoreRunning } from "./drift.ts";
import {
  CATCHUP_PAGE, CATCHUP_RATE, STEP_UP_MS, CONNECT_RATE, CONNECT_WINDOW_MS, DOC_LOOKUP_RATE, DOC_REVOKE_TIMEOUT_MS, MAX_DOCS_PER_ROOM, MAX_FOLDERS_PER_ROOM, MAX_FRAME_BYTES, MAX_PAYLOAD_BYTES, MAX_SIGNIN_BYTES, MAX_TEXT_BYTES, RATE_LIMIT, RATE_WINDOW_MS,
  RateWindow, SIGNIN_WINDOW_MS,
} from "./limits.ts";
import { WORKSPACE, crossOrigin, type PasskeyCredential } from "./workspace.ts";
import { generateAuthenticationOptions, verifyAuthenticationResponse, type AuthenticationResponseJSON, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { getAgentByName } from "agents";
import { GRANT_TTL_MS, mentions } from "./agent.ts";
import type { DocAccess, DocDO } from "./doc.ts";

/** A sponsor's post renews a grant that has this little time left (issue #93). */
export const GRANT_RENEW_WITHIN_MS = GRANT_TTL_MS / 2;

// meta keys: room_id and creator (identity, fixed at create), name (display name; free text, outside the chain),
// index_due, drift_due, anchor_due and decision_due (alarm schedules, ms since epoch), drift_queue (set once the queue
// below was backfilled from runs that were running before it existed), and run_activity (likewise for run_activity).
// drift_queue holds exactly the running runs, each with when drift last scored it (0 if never), so drift selection reads
// at most DRIFT_RUNS_PER_ALARM rows off its index instead of sorting every running run (issue #72). Triggers keep it
// in step with runs.state and drift.last_eval_at, so no write site can forget it.
// run_activity holds each run's latest event ts from a non-system actor, kept by a trigger on events, so the idle check
// reads one row per running run instead of the run's history (issue #72).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS commands (
  command_id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, actor TEXT NOT NULL, cmd_digest TEXT NOT NULL,
  key_id TEXT, grant_id TEXT, grant_rev INTEGER, sig TEXT, outcome TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, id TEXT NOT NULL UNIQUE, command_id TEXT, ts INTEGER NOT NULL,
  actor TEXT NOT NULL, sponsor TEXT, run TEXT, kind TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
  v INTEGER NOT NULL, tier TEXT NOT NULL, cost_micros INTEGER, prev TEXT NOT NULL, hash_v INTEGER NOT NULL,
  hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ev_subject ON events(subject, seq);
CREATE INDEX IF NOT EXISTS ev_run ON events(run, seq);
CREATE INDEX IF NOT EXISTS ev_command ON events(command_id);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, text TEXT, deleted_at INTEGER);
CREATE TABLE IF NOT EXISTS members (principal TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS agents (principal TEXT PRIMARY KEY, sponsor TEXT NOT NULL, key_id TEXT NOT NULL,
  public_key TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, principal TEXT NOT NULL, room TEXT NOT NULL, actions TEXT NOT NULL,
  parent TEXT, parent_rev INTEGER, parent_issuance TEXT, issued_by TEXT NOT NULL, expires_at INTEGER NOT NULL,
  rev INTEGER NOT NULL, issuance TEXT NOT NULL, revoked_at INTEGER);
CREATE INDEX IF NOT EXISTS grants_principal ON grants(principal);
CREATE TABLE IF NOT EXISTS wake (principal TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS superseded (grant_id TEXT PRIMARY KEY, principal TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, principal TEXT NOT NULL, state TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS runs_state ON runs(state);
CREATE TABLE IF NOT EXISTS drift (run TEXT PRIMARY KEY, flagged INTEGER NOT NULL, high_streak INTEGER NOT NULL, last_eval_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS drift_queue (run TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS drift_queue_at ON drift_queue(at);
CREATE TRIGGER IF NOT EXISTS runs_drift_queue_ins AFTER INSERT ON runs BEGIN
  DELETE FROM drift_queue WHERE run = NEW.id AND NEW.state <> 'running';
  INSERT OR IGNORE INTO drift_queue (run, at) SELECT NEW.id, coalesce((SELECT last_eval_at FROM drift WHERE run = NEW.id), 0) WHERE NEW.state = 'running';
END;
CREATE TRIGGER IF NOT EXISTS runs_drift_queue_upd AFTER UPDATE OF state ON runs BEGIN
  DELETE FROM drift_queue WHERE run = NEW.id AND NEW.state <> 'running';
  INSERT OR IGNORE INTO drift_queue (run, at) SELECT NEW.id, coalesce((SELECT last_eval_at FROM drift WHERE run = NEW.id), 0) WHERE NEW.state = 'running';
END;
CREATE TRIGGER IF NOT EXISTS drift_drift_queue AFTER INSERT ON drift BEGIN
  UPDATE drift_queue SET at = NEW.last_eval_at WHERE run = NEW.run;
END;
INSERT OR IGNORE INTO drift_queue (run, at) SELECT r.id, coalesce(d.last_eval_at, 0) FROM runs r LEFT JOIN drift d ON d.run = r.id
  WHERE r.state = 'running' AND NOT EXISTS (SELECT 1 FROM meta WHERE k = 'drift_queue');
INSERT OR IGNORE INTO meta (k, v) VALUES ('drift_queue', '1');
CREATE TABLE IF NOT EXISTS run_activity (run TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TRIGGER IF NOT EXISTS events_run_activity AFTER INSERT ON events WHEN NEW.run IS NOT NULL AND NEW.actor NOT LIKE 'system:%' BEGIN
  INSERT INTO run_activity (run, at) VALUES (NEW.run, NEW.ts) ON CONFLICT (run) DO UPDATE SET at = max(at, excluded.at);
END;
INSERT OR IGNORE INTO run_activity (run, at) SELECT e.run, max(e.ts) FROM events e
  WHERE e.run IS NOT NULL AND e.actor NOT LIKE 'system:%' AND NOT EXISTS (SELECT 1 FROM meta WHERE k = 'run_activity') GROUP BY e.run;
INSERT OR IGNORE INTO meta (k, v) VALUES ('run_activity', '1');
CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, run TEXT NOT NULL, principal TEXT NOT NULL, action TEXT NOT NULL,
  payload TEXT NOT NULL, payload_digest TEXT NOT NULL, risk_tier INTEGER NOT NULL, grant_id TEXT NOT NULL, grant_rev INTEGER NOT NULL,
  due_at INTEGER NOT NULL, state TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS decisions_run ON decisions(run, state);
CREATE TABLE IF NOT EXISTS passkey_gens (actor TEXT PRIMARY KEY, gen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_resets (actor TEXT NOT NULL, gen INTEGER NOT NULL, PRIMARY KEY (actor, gen));
CREATE TABLE IF NOT EXISTS applying (decision TEXT PRIMARY KEY, resolver TEXT NOT NULL, step_up INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS step_ups (actor TEXT NOT NULL, decision TEXT NOT NULL, challenge TEXT NOT NULL, payload_digest TEXT NOT NULL,
  origin TEXT NOT NULL, rp_id TEXT NOT NULL, creds TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (actor, decision));
CREATE INDEX IF NOT EXISTS decisions_due ON decisions(state, due_at);
CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  gen INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, parent TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS folder_names (event TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS doc_folders (doc TEXT PRIMARY KEY, folder TEXT NOT NULL);
`;

// member.add targets must be principals Access can mint (access.ts), so no client-chosen text reaches the chain.
const USER = /^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Agent ids come from the server-only addAgent RPC, never a client, and are restricted like command_id.
const AGENT = /^agent:[a-z0-9][a-z0-9-]{0,63}$/;
const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const INDEX_RESYNC_MS = 30_000;
/** Drift scorer v0 cadence: each running run is evaluated once a minute (plan doc, M1). */
const DRIFT_EVAL_MS = 60_000;
/** A running run with no non-system event for this long is stopped as idle (issue #72). */
export const IDLE_RUN_MS = 60 * 60_000;
/** ADR-3 Anchoring cadence, and the wait before retrying a failed anchor write. */
const ANCHOR_MS = 5 * 60_000;
const ANCHOR_RETRY_MS = 60_000;
/** How long a decision waits for its sponsor before it expires and stops the run (issue #83). */
export const DECISION_TTL_MS = 24 * 3_600_000;
/** The wait before retrying a failed expiry, so a failing one can't re-fire the alarm at once. */
const DECISION_RETRY_MS = 60_000;
/** The actor of a decision's expiry. */
const DECISION_SYSTEM = "system:decision";
const GRANT_SYSTEM = "system:grant";
const DRIFT_SYSTEM = "system:drift";
/** The actor of a doc's snapshot event (issue #86). */
const DOC_SYSTEM = "system:doc";

/** `p`, or a rejection once `ms` pass. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), ms); })])
    .finally(() => clearTimeout(timer));
}

/** The R2 key for an anchor of `head`: newest first under the room's prefix (the inverted epoch and seq sort that
 *  way), and naming its epoch and seq, so two heads never share a key. */
const anchorKey = (room: string, head: Head) =>
  `anchors/${room}/${String(999_999 - head.epoch).padStart(6, "0")}-${String(999_999_999_999 - head.seq).padStart(12, "0")}/${head.epoch}-${head.seq}.json`;
const AnchorBody = z.strictObject({ room_id: z.string(), epoch: z.int().nonnegative(), seq: z.int().positive(), hash: z.string().regex(/^[0-9a-f]{64}$/) });

export type VerifyReport = {
  ok: boolean;
  head: Head | null;
  /** The latest R2 anchor the chain was checked against; null before the first anchor. */
  anchor: Head | null;
  break?: ChainBreak;
  /** Applied agent commands whose stored sig was checked against the agent's recorded key. */
  commands: { checked: number; verified: number; failed: string[] };
};

/** The grant and signature an agent command carries: Ed25519 over signingPayload(), as 86 base64url chars. The last
 *  character's 4 unused bits must be zero, so each signature has one accepted encoding. */
const Auth = z.strictObject({
  grant_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  grant_rev: z.int().positive(),
  sig: z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/),
});
type Auth = z.infer<typeof Auth>;

const CmdFrame = z.object({
  t: z.literal("cmd"),
  command_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  cmd: z.object({
    kind: z.string().min(1).max(64),
    subject: z.string().min(1).max(200),
    body: z.record(z.string(), z.unknown()),
    actor: z.string().max(256).optional(),
  }),
  auth: Auth.optional(),
});
type CmdFrame = z.infer<typeof CmdFrame>;
/** A member's run.stop body (issue #50): the reason is a code, never free text. */
const MemberStopBody = z.strictObject({ reason: z.literal("stopped_by_member") });
const CatchupFrame = z.object({ t: z.literal("catchup"), after: z.int().nonnegative() });
const Frame = z.discriminatedUnion("t", [CmdFrame, CatchupFrame]);
/** A pending agent socket's one frame. verifySignIn checks every field against the room, the claim and the nonce. */
const SignInFrame = z.strictObject({
  t: z.literal("signin"),
  signin: z.strictObject({
    room_id: z.string().max(64), principal: z.string().max(80), key_id: z.string().max(64), nonce: z.string().max(64), ts: z.int(),
  }),
  sig: z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/),
});

// One query per page: message and reply text, doc titles and folder names ride along via the joins instead of one lookup
// per row.
const PAGE_SQL = `SELECT e.*, m.text AS text, d.title AS title, f.name AS name, dc.payload AS payload FROM events e
  LEFT JOIN messages m ON m.deleted_at IS NULL
    AND m.id = CASE e.kind WHEN 'message.posted' THEN json_extract(e.body, '$.message') WHEN 'run.output' THEN e.command_id END
  LEFT JOIN docs d ON e.kind = 'doc.created' AND d.id = json_extract(e.body, '$.doc')
  LEFT JOIN folder_names f ON e.kind IN ('folder.created', 'folder.renamed') AND f.event = e.id
  LEFT JOIN decisions dc ON e.kind = 'decision.requested' AND dc.id = e.command_id
  WHERE e.seq > ? AND e.seq <= ? ORDER BY e.seq LIMIT ?`;

/** A signed-in socket acts as `principal`; a pending agent socket (issue #35) has only its claim and no principal. */
type Attachment = { principal: string; until: number } | Pending;
/** `nonce` is null once any frame has used it; `refused` marks a socket whose sign-in failed, for a verify still awaited. */
type Pending = { claim: string; nonce: string | null; issued: number; after: number; refused?: true };
type RunState = "running" | "paused" | "stopped" | "finished";
type Schedule = "index_due" | "drift_due" | "anchor_due" | "decision_due" | "apply_due";
type RunChange = { id: string; state: RunState; created: boolean };
/** Grant writes one transaction makes (issue #93): `revoke` then `issue`, each with its event, and `supersede` (kept
 *  live, listed in `superseded`). */
type GrantWrites = { revoke: Grant[]; issue: Grant[]; supersede: Grant[] };
const noGrantWrites = (): GrantWrites => ({ revoke: [], issue: [], supersede: [] });
type AgentCmd = { command_id: string; cmd_digest: string; kind: AgentCommand; subject: string; body: Record<string, unknown>; auth: Auth | undefined };
type DecisionState = "pending" | DecisionOutcome;
type DecisionRow = { id: string; run: string; principal: string; action: string; payload: string; payload_digest: string; risk_tier: number;
  grant_id: string; grant_rev: number; due_at: number; state: DecisionState };
/** A decisions row to insert, or a pending one to close. */
type DecisionWrite = { open: DecisionRow } | { close: string; state: DecisionOutcome };

/** The run states each run-scoped agent command may be sent in, and the state it moves the run to. stopped and
 *  finished are terminal. run.start makes a new run, so it has no entry. */
const RUN_STEPS: Record<Exclude<AgentCommand, "run.start">, { from: RunState[]; to?: RunState }> = {
  "model.call": { from: ["running"] }, "tool.call": { from: ["running"] }, "tool.return": { from: ["running"] },
  "output.emit": { from: ["running"] }, "decision.request": { from: ["running"], to: "paused" },
  "run.pause": { from: ["running"], to: "paused" }, "run.resume": { from: ["paused"], to: "running" },
  "run.stop": { from: ["running", "paused"], to: "stopped" }, "run.finish": { from: ["running", "paused"], to: "finished" },
};

export type AgentAdmission =
  | { ok: true }
  | { ok: false; reason: "not_member" | "already_member" | "not_sponsor" | "key_mismatch" | "principal_revoked" };
export type GrantIssue =
  | { ok: true; grant: { id: string; rev: number } }
  | { ok: false; reason: "not_member" | "not_sponsor" | "already_expired" };
export type AgentAdmitted =
  | { ok: true; grant: { id: string; rev: number } }
  | { ok: false; reason: "not_member" | "not_sponsor" | "key_mismatch" | "principal_revoked" | "already_expired" };
type Attach = { text?: string; title?: string; name?: string; payload?: Record<string, unknown> };
type Planned = { ev: NewEvent; attach?: Attach };

/** grant.revoked for revision `g.rev` of grant `g.id`, by `actor` (the issuer, or the member removing its holder). */
const grantRevoked = (g: { id: string; rev: number }, actor: string, command_id: string | null, now: number): NewEvent => ({
  command_id, actor, sponsor: null, run: null, v: 1, cost_micros: null, id: uuidv7(now), ts: now,
  kind: "grant.revoked", subject: `grant:${g.id}`, body: { grant: g.id, rev: g.rev },
});

/** The events for `w`: each grant.revoked, then each grant.issued, with the grant's issuer as actor (issue #93). */
const grantEvents = (w: GrantWrites, command_id: string | null, now: number): NewEvent[] => [
  ...w.revoke.map((g) => grantRevoked(g, g.issued_by, command_id, now)),
  ...w.issue.map((g): NewEvent => ({ command_id, actor: g.issued_by, sponsor: null, run: null, v: 1, cost_micros: null, id: uuidv7(now), ts: now,
    kind: "grant.issued", subject: `grant:${g.id}`, body: { grant: g.id, rev: g.rev, principal: g.principal, actions: g.actions, expires_at: g.expires_at } })),
];

/** decision.resolved for decision `d`, by `actor`. Ids and digests only, like every body. */
const decisionResolved = (d: DecisionRow, outcome: DecisionOutcome, actor: string, sponsor: string, command_id: string | null, now: number,
  step_up: false | "passkey" = false): NewEvent => ({
  command_id, actor, sponsor, run: d.run, v: 1, cost_micros: null, id: uuidv7(now), ts: now, kind: "decision.resolved", subject: `decision:${d.id}`,
  body: { decision: d.id, outcome, payload_digest: d.payload_digest, grant_rev: d.grant_rev, step_up },
});

export type StepUpOptions =
  | { ok: true; options: PublicKeyCredentialRequestOptionsJSON; tier: number; phrase: string | null } | { ok: false; reason: string };

/** The outcome of checking an approval's step_up before resolveDecision (issue #84). */
type StepUp = { ok: true } | { ok: false; reason: "step_up_invalid" | "step_up_mismatch" | "phrase_mismatch" };

/** The raw Ed25519 key in strict base64url, or null if `s` is not exactly 32 bytes in canonical form or is a key
 *  anyone can forge for (isSafeEd25519Key). */
function rawKey(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(s)) return null;
  const out = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "="), (c) => c.charCodeAt(0));
  const back = btoa(String.fromCharCode(...out)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return out.length === 32 && back === s && isSafeEd25519Key(out) ? out : null;
}

/** The refusal for a body that failed its schema: the reason of the first field `byField` names, or `fallback`. A
 *  malformed folder or doc id names nothing in the room, so it reads as unknown (issue #86). */
function refusalOf(error: z.ZodError, byField: Record<string, string>, fallback: string): string {
  for (const issue of error.issues) {
    const key = issue.path[0];
    if (typeof key === "string" && byField[key] !== undefined) return byField[key];
  }
  return fallback;
}

/** `principal`'s window in `map`, made on first use. Only members get this far, so the map is bounded by the room. */
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const isPending = (a: Attachment): a is Pending => !("principal" in a);

function windowOf(map: Map<string, RateWindow>, principal: string, limit: number, windowMs: number): RateWindow {
  let w = map.get(principal);
  if (!w) map.set(principal, w = new RateWindow(limit, windowMs));
  return w;
}

export class RoomDO extends DurableObject<Env> {
  private head: Head | null = null;
  private roomId: string | null = null;
  private creator: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly frameWindows = new Map<string, RateWindow>();
  private readonly commandWindows = new Map<string, RateWindow>();
  private readonly catchupWindows = new Map<string, RateWindow>();
  private readonly connectWindows = new Map<string, RateWindow>();
  private readonly docLookupWindows = new Map<string, RateWindow>();
  /** Where anchors go. Tests replace it; nothing else does. */
  anchors: R2Bucket = this.env.ANCHORS;
  /** Wakes AgentDO `name` for `room`. Tests replace it; nothing else does. */
  waker: (name: string, room: string) => Promise<void> = (name, room) => getAgentByName(this.env.AGENT, name).then((a) => a.wake(room));
  /** The DocDO of doc `doc` in room `room` (issue #86). Tests replace it; nothing else does. */
  docStub: (room: string, doc: string) => DurableObjectStub<DocDO> = (room, doc) => this.env.DOC.getByName(`${room}:${doc}`);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalive pings are answered by the runtime without waking a hibernated room (verified in spike 4).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(SCHEMA);
      this.roomId = ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'room_id'").toArray()[0]?.v ?? null;
      this.creator = ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'creator'").toArray()[0]?.v ?? null;
      const last = ctx.storage.sql.exec<{ epoch: number; seq: number; hash: string }>(
        "SELECT epoch, seq, hash FROM events ORDER BY seq DESC LIMIT 1").toArray()[0];
      this.head = last ? { epoch: last.epoch, seq: last.seq, hash: last.hash } : null;
    });
  }

  override async fetch(req: Request): Promise<Response> {
    const header = req.headers.get("x-wf-principal");
    const claim = req.headers.get("x-wf-agent");
    // A person's principal comes from the Worker's Access check, which mints only user:; an agent's only from sign-in.
    const ok = claim === null ? header !== null && header.startsWith("user:") && Actor.safeParse(header).success : header === null && AGENT.test(claim);
    if (!ok) return new Response("unauthenticated", { status: 401 });
    const principal = (claim ?? header)!;
    const room = req.headers.get("x-wf-room");
    if (!room) return new Response("room required", { status: 400 });
    if (this.roomId !== null && this.roomId !== room) return new Response("room mismatch", { status: 409 });
    if (this.roomId === null || !this.isMember(principal)) return new Response("forbidden", { status: 403 });
    if (claim !== null && this.agentRecord(claim)?.revoked_at !== null) return new Response("forbidden", { status: 403 });
    // After the member check, so a plain GET answers 426 exactly when the handshake would be admitted: the shell reads
    // it as its membership probe (issue #24).
    if (req.headers.get("Upgrade") !== "websocket") return new Response("websocket required", { status: 426 });
    const after = Number(new URL(req.url).searchParams.get("after") ?? "0");
    if (!Number.isSafeInteger(after) || after < 0) return new Response("bad after", { status: 400 });
    if (!windowOf(this.connectWindows, principal, CONNECT_RATE, CONNECT_WINDOW_MS).hit(Date.now())) return new Response("rate_limited", { status: 429 });

    const { 0: client, 1: server } = new WebSocketPair();
    if (claim !== null) {
      const now = Date.now();
      this.closeStalePending(now);
      const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ claim, nonce, issued: now, after } satisfies Attachment);
      server.send(JSON.stringify({ t: "challenge", nonce }));
      return new Response(null, { status: 101, webSocket: client });
    }
    const until = this.head?.seq ?? 0;
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ principal, until } satisfies Attachment);
    this.sendPage(server, after, until);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Creates the room with `creator` as its first member. The Worker is the only caller, with a room id WorkspaceDO
   *  minted and an already-validated display name, or null for none. A repeat of the create that made the room (same
   *  creator and name) answers true and re-pushes the index, so a retried create finishes (issue #18); any other
   *  create of an existing room answers false. */
  async create(room: string, creator: string, name: string | null = null): Promise<boolean> {
    if (!Actor.safeParse(creator).success) throw new Error("bad creator");
    if (!ROOM_ID.test(room)) throw new Error("not a minted room id");
    if (this.ctx.id.name !== room) throw new Error("room name does not match this RoomDO");
    const run = this.queue.then(async () => {
      if (this.roomId !== null) {
        const held = this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'name'").toArray()[0]?.v ?? null;
        if (this.creator !== creator || held !== name) return false;
        await this.syncIndex().catch((e: unknown) => console.error("index sync failed; the alarm retries", e));
        return true;
      }
      const now = Date.now();
      const base = { command_id: null, actor: creator, sponsor: null, run: null, v: 1, cost_micros: null } as const;
      const { sealed, head } = await this.seal(room, null, [
        { ev: { ...base, id: uuidv7(now), ts: now, kind: "room.created", subject: `room:${room}`, body: { room } } },
        { ev: { ...base, id: uuidv7(now), ts: now, kind: "member.joined", subject: creator, body: { member: creator } } },
      ]);
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        sql.exec("INSERT INTO meta (k, v) VALUES ('room_id', ?), ('creator', ?)", room, creator);
        if (name !== null) sql.exec("INSERT INTO meta (k, v) VALUES ('name', ?)", name);
        sql.exec("INSERT INTO members (principal) VALUES (?)", creator);
        for (const { ev } of sealed) this.insertEvent(ev);
      });
      this.roomId = room;
      this.creator = creator;
      this.head = head;
      this.schedule("index_due", Date.now() + INDEX_RESYNC_MS);
      this.armAnchor();
      await this.syncIndex().catch((e: unknown) => console.error("index sync failed; the alarm retries", e));
      return true;
    });
    this.queue = run.then(() => undefined, (e: unknown) => console.error("room create failed", e));
    return run;
  }

  /** The display name for a member of this room, or null if `principal` is not one (GET /rooms). */
  summary(principal: string): { name: string | null } | null {
    if (this.roomId === null || !this.isMember(principal)) return null;
    return { name: this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'name'").toArray()[0]?.v ?? null };
  }

  /** Admits agent `agent.id` as a member, acting for `sponsor` (issue #34). Server-only RPC with no route yet: a
   *  caller must pass a server-derived sponsor (the Access principal), never one a client named. The sponsor must be a
   *  user member, and becomes the agent's sponsor for good. An agent's key never changes once recorded, so a stored
   *  command's sig still verifies from its row later; re-admitting it with another key is refused. */
  async addAgent(sponsor: string, agent: { id: string; key_id: string; public_key: string }): Promise<AgentAdmission> {
    if (!AGENT.test(agent.id) || !KEY_ID.test(agent.key_id) || rawKey(agent.public_key) === null) throw new Error("bad agent");
    return this.enqueue("add agent", async (): Promise<AgentAdmission> => {
      if (this.roomId === null || !sponsor.startsWith("user:") || !this.isMember(sponsor)) return { ok: false, reason: "not_member" };
      if (this.isMember(agent.id)) return { ok: false, reason: "already_member" };
      const held = this.agentRecord(agent.id);
      if (held && held.sponsor !== sponsor) return { ok: false, reason: "not_sponsor" };
      if (held && (held.key_id !== agent.key_id || held.public_key !== agent.public_key)) return { ok: false, reason: "key_mismatch" };
      if (held && held.revoked_at !== null) return { ok: false, reason: "principal_revoked" };
      const now = Date.now();
      const { sealed, head } = await this.seal(this.roomId, null, [{ ev: { command_id: null, actor: sponsor, sponsor: null, run: null, v: 1,
        cost_micros: null, id: uuidv7(now), ts: now, kind: "member.joined", subject: agent.id, body: { member: agent.id } } }]);
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        if (!held) sql.exec("INSERT INTO agents (principal, sponsor, key_id, public_key, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)",
          agent.id, sponsor, agent.key_id, agent.public_key, now);
        sql.exec("INSERT INTO members (principal) VALUES (?)", agent.id);
        for (const { ev } of sealed) this.insertEvent(ev);
      });
      this.head = head;
      this.broadcast(sealed);
      return { ok: true };
    });
  }

  /** Issues a root grant (issueRoot) for this room to `req.principal`, an agent member `sponsor` sponsors. Server-only
   *  RPC, like addAgent. `actions` are agent command kinds. Grants are never deleted: revoking sets revoked_at. */
  async grant(sponsor: string, req: { principal: string; actions: string[]; expires_at: number }): Promise<GrantIssue> {
    const { actions } = req;
    if (!Array.isArray(actions) || actions.length === 0 || !actions.every((a) => isAgentCommand(a)) || new Set(actions).size !== actions.length) throw new Error("bad actions");
    if (!Number.isSafeInteger(req.expires_at)) throw new Error("bad expires_at");
    return this.enqueue("grant", async (): Promise<GrantIssue> => {
      if (this.roomId === null || !sponsor.startsWith("user:") || !this.isMember(sponsor)) return { ok: false, reason: "not_member" };
      const agent = this.agentRecord(req.principal);
      if (!agent || agent.revoked_at !== null || agent.sponsor !== sponsor || !this.isMember(agent.id)) return { ok: false, reason: "not_sponsor" };
      const now = Date.now();
      if (!(now < req.expires_at)) return { ok: false, reason: "already_expired" };
      // Sorted, so the same set of actions always hashes the same.
      const g = issueRoot({ id: crypto.randomUUID(), principal: agent.id, room: this.roomId, actions: [...actions].sort(), expires_at: req.expires_at }, { actor: sponsor, now });
      const { sealed, head } = await this.seal(this.roomId, null, [{ ev: { command_id: null, actor: sponsor, sponsor: null, run: null, v: 1,
        cost_micros: null, id: uuidv7(now), ts: now, kind: "grant.issued", subject: `grant:${g.id}`,
        body: { grant: g.id, rev: g.rev, principal: g.principal, actions: g.actions, expires_at: g.expires_at } } }]);
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        sql.exec("INSERT INTO grants (id, principal, room, actions, parent, parent_rev, parent_issuance, issued_by, expires_at, rev, issuance, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          g.id, g.principal, g.room, JSON.stringify(g.actions), g.parent, g.parent_rev, g.parent_issuance, g.issued_by, g.expires_at, g.rev, g.issuance, g.revoked_at);
        for (const { ev } of sealed) this.insertEvent(ev);
      });
      this.head = head;
      this.broadcast(sealed);
      return { ok: true, grant: { id: g.id, rev: g.rev } };
    });
  }

  /** Admits `agent` for `sponsor` and grants it `req.actions` until `req.expires_at` in one transaction (issue #38):
   *  member.joined, unless it is already a member, then grant.issued. Server-only RPC like addAgent: the Worker passes
   *  the caller's Access principal. The agent is marked to be woken by its sponsor's @mentions. A repeat for the same
   *  sponsor and key issues a fresh grant, so a lapsed grant is renewed, and supersedes the agent's other grants as a
   *  renewal does (issue #93); any other key or sponsor is refused. */
  async admitAgent(sponsor: string, agent: { id: string; key_id: string; public_key: string }, req: { actions: string[]; expires_at: number }): Promise<AgentAdmitted> {
    if (!AGENT.test(agent.id) || !KEY_ID.test(agent.key_id) || rawKey(agent.public_key) === null) throw new Error("bad agent");
    const { actions } = req;
    if (!Array.isArray(actions) || actions.length === 0 || !actions.every((a) => isAgentCommand(a)) || new Set(actions).size !== actions.length) throw new Error("bad actions");
    if (!Number.isSafeInteger(req.expires_at)) throw new Error("bad expires_at");
    return this.enqueue("admit agent", async (): Promise<AgentAdmitted> => {
      if (this.roomId === null || !sponsor.startsWith("user:") || !this.isMember(sponsor)) return { ok: false, reason: "not_member" };
      const held = this.agentRecord(agent.id);
      if (held && held.sponsor !== sponsor) return { ok: false, reason: "not_sponsor" };
      if (held && (held.key_id !== agent.key_id || held.public_key !== agent.public_key)) return { ok: false, reason: "key_mismatch" };
      if (held && held.revoked_at !== null) return { ok: false, reason: "principal_revoked" };
      const now = Date.now();
      if (!(now < req.expires_at)) return { ok: false, reason: "already_expired" };
      const join = !this.isMember(agent.id);
      const g = issueRoot({ id: crypto.randomUUID(), principal: agent.id, room: this.roomId, actions: [...actions].sort(), expires_at: req.expires_at }, { actor: sponsor, now });
      const w = noGrantWrites();
      if (held) this.supersedeFor(w, agent.id);
      w.issue.push(g);
      const base = { command_id: null, actor: sponsor, sponsor: null, run: null, v: 1, cost_micros: null } as const;
      const { sealed, head } = await this.seal(this.roomId, null, [
        ...(join ? [{ ev: { ...base, id: uuidv7(now), ts: now, kind: "member.joined" as const, subject: agent.id, body: { member: agent.id } } }] : []),
        ...grantEvents(w, null, now).map((ev) => ({ ev })),
      ]);
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        if (!held) sql.exec("INSERT INTO agents (principal, sponsor, key_id, public_key, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)",
          agent.id, sponsor, agent.key_id, agent.public_key, now);
        if (join) sql.exec("INSERT INTO members (principal) VALUES (?)", agent.id);
        sql.exec("INSERT OR IGNORE INTO wake (principal) VALUES (?)", agent.id);
        this.writeGrants(w, now);
        for (const { ev } of sealed) this.insertEvent(ev);
      });
      this.head = head;
      this.broadcast(sealed);
      return { ok: true, grant: { id: g.id, rev: g.rev } };
    });
  }

  /** Revokes a live grant. Only its issuer may; true if this call revoked it. Runs in the queue, so every command
   *  authorized before it commits first and none after it is authorized by the grant. While a renewal overlaps (issue
   *  #93), the agent's other unrevoked grants from the same issuer go with it, superseded or fresh, so revoking either
   *  ends the agent's authority. */
  async revokeGrant(actor: string, grantId: string): Promise<boolean> {
    return this.enqueue("revoke grant", async () => {
      const g = this.grantRecord(grantId);
      if (this.roomId === null || !g || g.revoked_at !== null || g.issued_by !== actor) return false;
      const now = Date.now();
      const w = noGrantWrites();
      // While a renewal overlaps, the agent's unrevoked grants are its superseded ones and the fresh one: revoking any
      // of them revokes all those from this issuer.
      const overlap = this.supersededOf(g.principal).length > 0
        ? this.unrevokedGrantsOf([g.principal]).map((r) => this.grantRecord(r.id)!).filter((o) => o.id !== g.id && o.issued_by === actor)
        : [];
      w.revoke.push(g, ...overlap);
      const { sealed, head } = await this.seal(this.roomId, null, grantEvents(w, null, now).map((ev) => ({ ev })));
      this.ctx.storage.transactionSync(() => {
        this.writeGrants(w, now);
        for (const { ev } of sealed) this.insertEvent(ev);
      });
      this.head = head;
      this.broadcast(sealed);
      return true;
    });
  }

  /** Runs in `queue`. Pushes the member index if a retry is pending (early is harmless: the push is idempotent and
   *  follows the commit), and scores running runs once drift_due has passed. Neither failure throws, so one can't hold
   *  up the other: a failed push retries after INDEX_RESYNC_MS, a failed evaluation at the next DRIFT_EVAL_MS. */
  override async alarm(): Promise<void> {
    const anchor = this.due("anchor_due");
    if (anchor !== null && anchor <= Date.now()) await this.anchor();
    await this.enqueue("alarm", async () => {
      const now = Date.now();
      const index = this.due("index_due");
      const drift = this.due("drift_due");
      const decide = this.due("decision_due");
      if (decide !== null && decide <= now) {
        await this.expireDecisions(now).catch((e: unknown) => {
          console.error("decision expiry failed; retrying", e);
          this.setDue("decision_due", now + DECISION_RETRY_MS);
        });
      }
      // An alarm with no schedule recorded was set before they existed, as an index retry.
      // apply_due needs nothing here: settleApplies ran at the start of this task and set it again if it must retry.
      if (index !== null || (drift === null && anchor === null && decide === null && this.due("apply_due") === null)) {
        const pushed = await this.syncIndex().then(() => true, (e: unknown) => { console.error("index sync failed; the alarm retries", e); return false; });
        this.setDue("index_due", pushed ? null : now + INDEX_RESYNC_MS);
      }
      // A run that started before drift_due existed has none recorded, so it is due now.
      if (drift === null ? this.hasRunningRun() : drift <= now) {
        await this.endStaleRuns(now).catch((e: unknown) => console.error("ending stale runs failed; retrying next cycle", e));
        await this.scoreDrift(now).catch((e: unknown) => console.error("drift scoring failed; retrying next cycle", e));
        this.setDue("drift_due", this.hasRunningRun() ? now + DRIFT_EVAL_MS : null);
      }
      this.rearm();
    });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment;
    if (isPending(att)) return this.signIn(ws, att, data);
    const { principal, until } = att;
    const now = Date.now();
    const limited = () => { try { ws.close(1013, "rate_limited"); } catch { /* already closing */ } };
    if (!windowOf(this.frameWindows, principal, RATE_LIMIT + CATCHUP_RATE, RATE_WINDOW_MS).hit(now)) return limited();
    if (!this.isMember(principal)) return this.refuseNonMember(ws);
    if ((typeof data === "string" ? new TextEncoder().encode(data) : data).byteLength > MAX_FRAME_BYTES) {
      ws.send(JSON.stringify({ t: "err", code: "frame_too_large" }));
      return;
    }
    let frame: z.infer<typeof Frame>;
    try {
      frame = Frame.parse(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)));
    } catch {
      ws.send(JSON.stringify({ t: "err", code: "bad_frame" }));
      return;
    }
    if (frame.t === "catchup") {
      if (!windowOf(this.catchupWindows, principal, CATCHUP_RATE, RATE_WINDOW_MS).hit(now)) {
        ws.send(JSON.stringify({ t: "err", code: "catchup_rate_limited" }));
        return;
      }
      this.sendPage(ws, frame.after, until);
      return;
    }
    if (!windowOf(this.commandWindows, principal, RATE_LIMIT, RATE_WINDOW_MS).hit(now)) return limited();
    const parsed = frame;
    const run = this.queue.then(async () => {
      await this.settleApplies().catch((e: unknown) => console.error("settling approvals failed", e));
      return this.apply(ws, principal, parsed);
    });
    this.queue = run.catch((e: unknown) => {
      console.error("room apply failed", e);
      try { ws.send(JSON.stringify({ t: "err", code: "internal", command_id: parsed.command_id })); } catch { /* socket gone */ }
    });
    await this.queue;
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try { ws.close(code, reason); } catch { /* already closed */ }
  }

  /** A pending agent socket's one frame (issue #35). The nonce is consumed first, with no await before it, so a second
   *  frame finds none even while this one's verify is awaited, and marks the socket refused. */
  private async signIn(ws: WebSocket, pending: Pending, data: string | ArrayBuffer): Promise<void> {
    const refuse = () => {
      try { ws.serializeAttachment({ ...pending, nonce: null, refused: true } satisfies Attachment); } catch { /* closed */ }
      try { ws.close(1008, "sign-in failed"); } catch { /* already closing */ }
    };
    const { claim, nonce, issued, after } = pending;
    ws.serializeAttachment({ ...pending, nonce: null } satisfies Attachment);
    const now = Date.now();
    if (nonce === null || !(now - issued <= SIGNIN_WINDOW_MS) || this.roomId === null) return refuse();
    if ((typeof data === "string" ? new TextEncoder().encode(data) : data).byteLength > MAX_SIGNIN_BYTES) return refuse();
    let frame: z.infer<typeof SignInFrame>;
    try {
      frame = SignInFrame.parse(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)));
    } catch {
      return refuse();
    }
    const agent = this.agentRecord(claim);
    if (!agent || !this.isMember(claim)) return refuse();
    const result = await verifySignIn(agent, frame.signin, frame.sig, { room_id: this.roomId, nonce, now });
    // A removal, a revocation or another frame on this socket may have landed during the await.
    const held = this.agentRecord(claim);
    const current = ws.deserializeAttachment() as Attachment;
    if (!result.ok || !held || held.revoked_at !== null || held.key_id !== agent.key_id || held.public_key !== agent.public_key
      || !this.isMember(claim) || !isPending(current) || current.refused || ws.readyState !== WebSocket.OPEN) return refuse();
    // No await from here: `until` is the head when the socket starts getting broadcasts, as in fetch.
    const until = this.head?.seq ?? 0;
    ws.serializeAttachment({ principal: claim, until } satisfies Attachment);
    ws.send(JSON.stringify({ t: "signed_in", principal: claim, until }));
    this.sendPage(ws, after, until);
  }

  /** Closes pending agent sockets whose challenge is older than SIGNIN_WINDOW_MS or whose claim is no longer a live member. */
  private closeStalePending(now: number): void {
    for (const peer of this.ctx.getWebSockets()) {
      const a = peer.deserializeAttachment() as Attachment;
      if (isPending(a) && !(now - a.issued <= SIGNIN_WINDOW_MS && this.isMember(a.claim) && this.agentRecord(a.claim)?.revoked_at === null)) {
        try { peer.close(1008, "sign-in expired"); } catch { /* closed */ }
      }
    }
  }

  private async apply(ws: WebSocket, principal: string, { command_id, cmd, auth }: CmdFrame): Promise<void> {
    if (!this.isMember(principal)) return this.refuseNonMember(ws);
    const roomId = this.roomId!;
    const cmd_digest = await commandDigest({ command_id, ...cmd });
    const seen = this.ctx.storage.sql.exec<{ outcome: string; actor: string; cmd_digest: string }>(
      "SELECT outcome, actor, cmd_digest FROM commands WHERE command_id = ?", command_id).toArray()[0];
    if (seen) {
      // A replay answers only the principal and command that first used this id; anything else learns nothing.
      if (seen.actor !== principal || seen.cmd_digest !== cmd_digest) {
        try { ws.send(JSON.stringify({ t: "err", code: "command_id_taken", command_id })); } catch { /* socket gone */ }
        return;
      }
      const seqs = this.ctx.storage.sql.exec<{ seq: number }>("SELECT seq FROM events WHERE command_id = ? ORDER BY seq", command_id).toArray().map((r) => r.seq);
      const reason = seen.outcome === "rejected" ? this.rejectionReason(command_id) : undefined;
      try { ws.send(JSON.stringify({ t: "ack", command_id, outcome: seen.outcome, ...(reason ? { reason } : {}), seqs })); } catch { /* socket gone */ }
      return;
    }

    const stepUp = cmd.kind === "decision.resolve" && principal.startsWith("user:") ? await this.checkStepUp(principal, cmd.body) : undefined;
    const now = Date.now();
    const base = { command_id, actor: principal, sponsor: null, run: null, v: 1, cost_micros: null } as const;
    let outcome: "applied" | "rejected" = "applied";
    let reason: string | undefined;
    let message: { id: string; text: string } | undefined;
    let membership: { add: boolean; member: string; agents: string[] } | undefined;
    let run: RunChange | undefined;
    let stopped: { id: string; sponsor: string }[] = [];
    let grants = noGrantWrites();
    const decisions: DecisionWrite[] = [];
    let wake: string | undefined;
    let doc: { id: string; title: string; folder: string | null } | undefined;
    let folder: { id: string; name: string; event: string; created: boolean } | undefined;
    let move: { doc: string; folder: string | null } | undefined;
    const planned: Planned[] = [];
    /** Withdraws run `id`'s pending decision, if any, as the run ends by this command. */
    const withdraw = (id: string, sponsor: string) => {
      const d = this.pendingDecision(id);
      if (!d) return;
      planned.push({ ev: decisionResolved(d, "withdrawn", principal, sponsor, command_id, now) });
      decisions.push({ close: d.id, state: "withdrawn" });
    };

    const text = cmd.body["text"];
    if (cmd.actor !== undefined && cmd.actor !== principal) {
      outcome = "rejected"; reason = "spoofed_actor";
    } else if (principal.startsWith("agent:") && !isAgentCommand(cmd.kind)) {
      // Every other kind is checked as a person's command, with no signature or grant, so agents may not send them.
      outcome = "rejected"; reason = "not_for_agents";
    } else if (cmd.kind === "run.stop" && principal.startsWith("user:")) {
      const r = this.memberStop(cmd.subject, cmd.body);
      if ("reason" in r || this.applyingOn([r.id])) {
        outcome = "rejected"; reason = "reason" in r ? r.reason : "decision_applying";
      } else {
        withdraw(r.id, r.sponsor);
        planned.push({ ev: { ...base, sponsor: r.sponsor, run: r.id, id: uuidv7(now), ts: now, kind: "run.stopped", subject: `run:${r.id}`, body: { reason: "stopped_by_member" } } });
        run = { id: r.id, state: "stopped", created: false };
      }
    } else if (cmd.kind === "decision.resolve") {
      const r = this.resolveDecision(roomId, principal, cmd.subject, cmd.body, now, stepUp);
      // An approved proposal changes its doc first; the decision stays pending if the DocDO refuses (issue #87). A
      // decision whose approval is still being settled can only be approved again, which is idempotent.
      const refused = "reason" in r ? r.reason
        : r.outcome === "denied" && this.applyingOn([r.d.run]) ? "decision_applying"
        : r.outcome === "approved" && r.d.action === DOC_EDIT_ACTION ? await this.applyProposal(roomId, r.d, principal, r.d.risk_tier > 0) : null;
      if ("reason" in r || refused !== null) {
        outcome = "rejected"; reason = refused!;
      } else {
        const { d, sponsor } = r;
        const approved = r.outcome === "approved";
        planned.push({ ev: decisionResolved(d, r.outcome, principal, sponsor, command_id, now, approved && d.risk_tier > 0 ? "passkey" : false) });
        planned.push({ ev: { ...base, sponsor, run: d.run, id: uuidv7(now), ts: now, subject: `run:${d.run}`,
          ...(approved ? { kind: "run.resumed" as const, body: {} } : { kind: "run.stopped" as const, body: { reason: "decision_denied" } }) } });
        run = { id: d.run, state: approved ? "running" : "stopped", created: false };
        decisions.push({ close: d.id, state: r.outcome });
        if (approved) wake = d.principal;
      }
    } else if (isAgentCommand(cmd.kind)) {
      const r = await this.agentCommand(roomId, principal, { command_id, cmd_digest, kind: cmd.kind, subject: cmd.subject, body: cmd.body, auth }, now);
      if ("reason" in r) {
        outcome = "rejected"; reason = r.reason;
      } else {
        if (r.reply !== undefined) message = { id: command_id, text: r.reply };
        for (const ev of r.pre ?? []) planned.push({ ev });
        const attach: Attach = { ...(r.reply !== undefined ? { text: r.reply } : {}), ...(r.payload ? { payload: r.payload } : {}) };
        planned.push({ ev: r.ev, ...(Object.keys(attach).length > 0 ? { attach } : {}) });
        run = r.run;
        if (r.decision) decisions.push(r.decision);
      }
    } else if (cmd.kind === "member.add" || cmd.kind === "member.remove") {
      const member = cmd.body["member"];
      reason = this.membershipRefusal(principal, cmd.kind, member);
      // A removal waits while one of the runs it would stop has an approval being settled (issue #87).
      if (reason === undefined && typeof member === "string" && cmd.kind === "member.remove"
        && this.applyingOn(this.openRuns([member, ...this.agentsOf(member)]).map((r) => r.id))) reason = "decision_applying";
      if (reason !== undefined || typeof member !== "string") {
        outcome = "rejected";
      } else {
        // A removed sponsor's agents leave with them: an agent never keeps a seat its sponsor lost.
        membership = { add: cmd.kind === "member.add", member, agents: cmd.kind === "member.add" ? [] : this.agentsOf(member) };
        for (const m of [member, ...membership.agents]) {
          planned.push({ ev: { ...base, id: uuidv7(now), ts: now, kind: membership.add ? "member.joined" : "member.left", subject: m, body: { member: m } } });
        }
        // The same grants the transaction's UPDATE revokes: nothing else writes grants while this command holds the queue.
        if (!membership.add) for (const g of this.unrevokedGrantsOf([member, ...membership.agents])) planned.push({ ev: grantRevoked(g, principal, command_id, now) });
        // A leaving agent's open runs stop with it, so a re-admitted agent can't continue them. These events go last.
        if (!membership.add) stopped = this.openRuns([member, ...membership.agents]);
        for (const r of stopped) {
          withdraw(r.id, r.sponsor);
          planned.push({ ev: { ...base, sponsor: r.sponsor, run: r.id, id: uuidv7(now), ts: now, kind: "run.stopped", subject: `run:${r.id}`, body: { reason: "member_left" } } });
        }
      }
    } else if (cmd.kind === "message.post" && typeof text === "string" && new TextEncoder().encode(text).byteLength > MAX_TEXT_BYTES) {
      outcome = "rejected"; reason = "text_too_long";
    } else if (cmd.kind === "message.post" && typeof text === "string" && text.length > 0 && cmd.body["doc"] !== undefined
      && !(typeof cmd.body["doc"] === "string" && this.ctx.storage.sql.exec("SELECT 1 FROM docs WHERE id = ?", cmd.body["doc"]).toArray().length === 1)) {
      outcome = "rejected"; reason = "unknown_doc";
    } else if (cmd.kind === "message.post" && typeof text === "string" && text.length > 0) {
      message = { id: command_id, text };
      const doc = typeof cmd.body["doc"] === "string" ? { doc: cmd.body["doc"] } : {};
      planned.push({
        ev: { ...base, id: uuidv7(now), ts: now, kind: "message.posted", subject: `message:${message.id}`,
          body: { message: message.id, digest: await sha256Hex(text), ...doc } },
        attach: { text },
      });
      grants = this.renewals(roomId, principal, now);
    } else if (cmd.kind === "doc.create") {
      // The title is free text: it stays in `docs` beside the log, and the body commits to it by digest (issue #86).
      const body = DocCreateBody.safeParse(cmd.body);
      const into = body.success ? body.data.folder ?? null : null;
      if (!body.success) {
        outcome = "rejected"; reason = refusalOf(body.error, { title: "bad_title", folder: "unknown_folder" }, "bad_title");
      } else if (this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM docs").one().n >= MAX_DOCS_PER_ROOM) {
        outcome = "rejected"; reason = "doc_limit";
      } else if (into !== null && this.folderName(into) === null) {
        outcome = "rejected"; reason = "unknown_folder";
      } else {
        // The DocDO exists before the event that names it. If the commit below fails, it is an empty DocDO no event
        // names and docAccess refuses (no docs row), so it can never be opened.
        const id = crypto.randomUUID();
        await this.docStub(roomId, id).init(roomId, id);
        doc = { id, title: body.data.title, folder: into };
        planned.push({ ev: { ...base, id: uuidv7(now), ts: now, kind: "doc.created", subject: `doc:${id}`,
          body: { doc: id, title_digest: await sha256Hex(doc.title), ...(into !== null ? { folder: into } : {}) } }, attach: { title: doc.title } });
      }
    } else if (cmd.kind === "folder.create") {
      // Like a doc's title, the name stays beside the log and the body commits to it by digest (issue #86).
      const body = FolderCreateBody.safeParse(cmd.body);
      if (!body.success) {
        outcome = "rejected"; reason = "bad_name";
      } else if (this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM folders").one().n >= MAX_FOLDERS_PER_ROOM) {
        outcome = "rejected"; reason = "folder_limit";
      } else {
        folder = { id: crypto.randomUUID(), name: body.data.name, event: uuidv7(now), created: true };
        planned.push({ ev: { ...base, id: folder.event, ts: now, kind: "folder.created", subject: `folder:${folder.id}`,
          body: { folder: folder.id, name_digest: await sha256Hex(folder.name) } }, attach: { name: folder.name } });
      }
    } else if (cmd.kind === "folder.rename") {
      const body = FolderRenameBody.safeParse(cmd.body);
      const held = body.success ? this.folderName(body.data.folder) : null;
      if (!body.success) {
        outcome = "rejected"; reason = refusalOf(body.error, { name: "bad_name", folder: "unknown_folder" }, "bad_body");
      } else if (held === null) {
        outcome = "rejected"; reason = "unknown_folder";
      } else if (held === body.data.name) {
        outcome = "rejected"; reason = "unchanged";
      } else {
        folder = { id: body.data.folder, name: body.data.name, event: uuidv7(now), created: false };
        planned.push({ ev: { ...base, id: folder.event, ts: now, kind: "folder.renamed", subject: `folder:${folder.id}`,
          body: { folder: folder.id, name_digest: await sha256Hex(folder.name) } }, attach: { name: folder.name } });
      }
    } else if (cmd.kind === "doc.move") {
      const body = DocMoveBody.safeParse(cmd.body);
      const sql = this.ctx.storage.sql;
      if (!body.success) {
        outcome = "rejected"; reason = refusalOf(body.error, { doc: "unknown_doc", folder: "unknown_folder" }, "bad_body");
      } else if (sql.exec("SELECT 1 FROM docs WHERE id = ?", body.data.doc).toArray().length === 0) {
        outcome = "rejected"; reason = "unknown_doc";
      } else if (body.data.folder !== null && this.folderName(body.data.folder) === null) {
        outcome = "rejected"; reason = "unknown_folder";
      } else if ((sql.exec<{ folder: string }>("SELECT folder FROM doc_folders WHERE doc = ?", body.data.doc).toArray()[0]?.folder ?? null) === body.data.folder) {
        outcome = "rejected"; reason = "unchanged";
      } else {
        move = { doc: body.data.doc, folder: body.data.folder };
        planned.push({ ev: { ...base, id: uuidv7(now), ts: now, kind: "doc.moved", subject: `doc:${move.doc}`, body: { doc: move.doc, folder: move.folder } } });
      }
    } else {
      outcome = "rejected"; reason = "unknown_command";
    }
    // The command that ends an agent's last open run revokes the grants a renewal superseded during it (issue #93).
    if (outcome === "applied" && run && !run.created && (run.state === "stopped" || run.state === "finished")) {
      const agent = this.ctx.storage.sql.exec<{ principal: string }>("SELECT principal FROM runs WHERE id = ?", run.id).toArray()[0]?.principal;
      if (agent !== undefined && this.openRuns([agent]).every((r) => r.id === run!.id)) grants.revoke.push(...this.supersededOf(agent));
    }
    // Under this command's id, since the seal binds every event to its digest.
    for (const ev of grantEvents(grants, command_id, now)) planned.push({ ev });
    if (outcome === "rejected") {
      planned.push({ ev: { ...base, id: uuidv7(now), ts: now, kind: "command.rejected", subject: `command:${command_id}`,
        body: { command_id, reason, ...(cmd.actor !== undefined ? { claimed_actor_digest: await sha256Hex(cmd.actor) } : {}) } } });
    }

    const { sealed, head } = await this.seal(roomId, cmd_digest, planned);
    // Every doc first (issue #86): their sockets close 1008 now, and a doc that can't be reached aborts the removal
    // before the gate index has changed. Then close the gate; if the index can't be reached, nothing is committed.
    // Each attempt holds under its own token, so releasing an aborted one can't lift a retry's hold at the same seq.
    const docHold = membership && !membership.add ? { seq: (this.head?.seq ?? 0) + 1, token: crypto.randomUUID() } : null;
    if (membership && !membership.add) await this.revokeDocs(roomId, [membership.member, ...membership.agents], docHold!);
    if (membership && !membership.add) {
      try { await this.workspace().revoke(roomId, membership.member, head!.seq); } catch (e) { this.releaseDocs(roomId, docHold!.token); throw e; }
    }

    const sql = this.ctx.storage.sql;
    try {
      this.ctx.storage.transactionSync(() => {
        // The auth a command presented is kept even when it was refused; key_id is the key the room checks it against.
        sql.exec("INSERT INTO commands (command_id, received_at, actor, cmd_digest, key_id, grant_id, grant_rev, sig, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          command_id, now, principal, cmd_digest, auth ? this.agentRecord(principal)?.key_id ?? null : null,
          auth?.grant_id ?? null, auth?.grant_rev ?? null, auth?.sig ?? null, outcome);
        if (message) sql.exec("INSERT INTO messages (id, text) VALUES (?, ?)", message.id, message.text);
        this.writeGrants(grants, now);
        if (membership?.add) sql.exec("INSERT INTO members (principal) VALUES (?)", membership.member);
        if (membership && !membership.add) {
          for (const m of [membership.member, ...membership.agents]) {
            sql.exec("DELETE FROM members WHERE principal = ?", m);
            sql.exec("UPDATE grants SET revoked_at = ? WHERE principal = ? AND revoked_at IS NULL", now, m);
            sql.exec("DELETE FROM superseded WHERE principal = ?", m);
          }
          for (const r of stopped) sql.exec("UPDATE runs SET state = 'stopped' WHERE id = ?", r.id);
        }
        if (run?.created) sql.exec("INSERT INTO runs (id, principal, state) VALUES (?, ?, ?)", run.id, principal, run.state);
        else if (run) sql.exec("UPDATE runs SET state = ? WHERE id = ?", run.state, run.id);
        for (const w of decisions) this.writeDecision(w);
        if (doc) sql.exec("INSERT INTO docs (id, title, created_by, created_at) VALUES (?, ?, ?, ?)", doc.id, doc.title, principal, now);
        if (doc && doc.folder !== null) sql.exec("INSERT INTO doc_folders (doc, folder) VALUES (?, ?)", doc.id, doc.folder);
        if (folder?.created) sql.exec("INSERT INTO folders (id, name, parent, created_by, created_at) VALUES (?, ?, NULL, ?, ?)", folder.id, folder.name, principal, now);
        else if (folder) sql.exec("UPDATE folders SET name = ? WHERE id = ?", folder.name, folder.id);
        if (folder) sql.exec("INSERT INTO folder_names (event, name) VALUES (?, ?)", folder.event, folder.name);
        if (move?.folder === null) sql.exec("DELETE FROM doc_folders WHERE doc = ?", move.doc);
        else if (move) sql.exec("INSERT INTO doc_folders (doc, folder) VALUES (?, ?) ON CONFLICT (doc) DO UPDATE SET folder = excluded.folder", move.doc, move.folder);
        for (const { ev } of sealed) this.insertEvent(ev);
      });
    } catch (e) {
      // A failed commit after the gate revoke leaves the index ahead of the room, as before issue #86.
      if (docHold !== null) this.releaseDocs(roomId, docHold.token);
      throw e;
    }
    this.head = head;
    if (decisions.length > 0) this.syncDecisionDue();
    if (membership) this.schedule("index_due", Date.now() + INDEX_RESYNC_MS);
    // A run that starts or resumes starts the drift schedule, unless one is already running (issue #37).
    if (run?.state === "running" && this.due("drift_due") === null) this.schedule("drift_due", now + DRIFT_EVAL_MS);

    this.broadcast(sealed);
    if (membership) await this.syncIndex().catch((e: unknown) => console.error("index sync failed; the alarm retries", e));
    // The socket may have closed (1013) while this command waited in the queue; a resend of command_id gets this outcome.
    try { ws.send(JSON.stringify({ t: "ack", command_id, outcome, ...(reason ? { reason } : {}), seqs: sealed.map((s) => s.ev.seq) })); } catch { /* socket gone */ }
    if (message && outcome === "applied" && principal.startsWith("user:")) this.wakeMentioned(roomId, principal, message.text);
    if (wake !== undefined) this.wakeApproved(roomId, wake);
  }

  /** The current name of folder `id` in this room, or null if the room never minted it (issue #86). */
  private folderName(id: string): string | null {
    return this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM folders WHERE id = ?", id).toArray()[0]?.name ?? null;
  }

  /** Whether the room created doc `doc`, for the Worker to ask before it addresses that DocDO (issue #86), so a doc id
   *  the room never minted reaches no DocDO. `principal` (the Worker's, already checked a member) only keys the
   *  DOC_LOOKUP_RATE window, which every lookup counts against, found or not. */
  async docLookup(principal: string, doc: string): Promise<"ok" | "missing" | "rate_limited"> {
    if (typeof principal !== "string" || !windowOf(this.docLookupWindows, principal, DOC_LOOKUP_RATE, CONNECT_WINDOW_MS).hit(Date.now())) return "rate_limited";
    if (!DOC_ID.test(doc) || this.roomId === null) return "missing";
    return this.ctx.storage.sql.exec("SELECT 1 FROM docs WHERE id = ?", doc).toArray().length === 1 ? "ok" : "missing";
  }

  /** The room's membership for DocDO `doc` (issue #86): every member, at the head seq; null for a doc this room never
   *  created. Runs in the queue, so it never observes a removal in flight: its seq is either before the removal's
   *  revokeDocs hold or at or after its commit. Takes no principal. */
  async docAccess(doc: string): Promise<DocAccess | null> {
    if (!DOC_ID.test(doc)) return null;
    return this.enqueue("doc access", () => {
      if (this.roomId === null || this.ctx.storage.sql.exec("SELECT 1 FROM docs WHERE id = ?", doc).toArray().length === 0) return null;
      const members = this.ctx.storage.sql.exec<{ principal: string }>("SELECT principal FROM members ORDER BY principal").toArray().map((r) => r.principal);
      return { seq: this.head?.seq ?? 0, members };
    });
  }

  /** A DocDO's poke after it compacted (issue #86). Carries nothing: the room reads the DocDO's current snapshot back
   *  and appends doc.snapshotted {doc, gen, digest, bytes, editors} by system:doc, once per generation. Returns the
   *  newest generation the log records for the doc. */
  async docSnapshotted(doc: string): Promise<number> {
    if (!DOC_ID.test(doc)) throw new Error("bad doc id");
    return this.enqueue("doc snapshot", async () => {
      const roomId = this.roomId;
      const row = this.ctx.storage.sql.exec<{ gen: number }>("SELECT gen FROM docs WHERE id = ?", doc).toArray()[0];
      if (roomId === null || !row) throw new Error("no such doc");
      const raw = await this.docStub(roomId, doc).snapshotInfo();
      if (raw === null) return row.gen;
      const info = DocSnapshotInfo.parse(raw);
      const held = this.ctx.storage.sql.exec<{ gen: number }>("SELECT gen FROM docs WHERE id = ?", doc).one().gen;
      if (info.gen <= held) return held;
      const now = Date.now();
      const { sealed, head } = await this.seal(roomId, null, [{ ev: { command_id: null, actor: DOC_SYSTEM, sponsor: null, run: null, v: 1,
        cost_micros: null, id: uuidv7(now), ts: now, kind: "doc.snapshotted", subject: `doc:${doc}`, body: { doc, ...info } } }]);
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("UPDATE docs SET gen = ? WHERE id = ?", info.gen, doc);
        for (const { ev } of sealed) this.insertEvent(ev);
      });
      this.head = head;
      this.broadcast(sealed);
      return info.gen;
    });
  }

  /** Rejects the pending doc.edit decisions whose proposals in `doc` went stale (issue #87): the DocDO's poke carries
   *  nothing, so the stale list is read back from it. Each is decision.resolved(denied) then run.stopped
   *  {reason: "proposal_stale"}, both by system:decision, in one transaction. Takes no principal. */
  async proposalsStale(doc: string): Promise<void> {
    if (!DOC_ID.test(doc)) throw new Error("bad doc id");
    return this.enqueue("stale proposals", async () => {
      const roomId = this.roomId;
      if (roomId === null || this.ctx.storage.sql.exec("SELECT 1 FROM docs WHERE id = ?", doc).toArray().length === 0) throw new Error("no such doc");
      const stale = new Map((await this.docStub(roomId, doc).staleProposals()).map((p) => [p.decision, p.digest]));
      if (stale.size === 0) return;
      const pending = this.ctx.storage.sql.exec<DecisionRow & { sponsor: string }>(
        "SELECT d.*, a.sponsor FROM decisions d JOIN agents a ON a.principal = d.principal WHERE d.state = 'pending' AND d.action = ? AND d.id NOT IN (SELECT decision FROM applying) ORDER BY d.rowid",
        DOC_EDIT_ACTION).toArray();
      const due = pending.filter((d) => {
        const p = DocEditPayload.safeParse(JSON.parse(d.payload) as unknown);
        return p.success && p.data.doc === doc && stale.get(d.id) === p.data.update;
      });
      await this.rejectStale(roomId, due);
    });
  }

  /** Rejects pending doc.edit decisions `due`, whose proposals went stale: decision.resolved(denied) then run.stopped
   *  {reason: "proposal_stale"}, both by system:decision, in one transaction. Runs in the queue. */
  private async rejectStale(roomId: string, due: (DecisionRow & { sponsor: string })[]): Promise<void> {
    if (due.length === 0) return;
    const now = Date.now();
    const planned: Planned[] = due.flatMap((d) => [
      { ev: decisionResolved(d, "denied", DECISION_SYSTEM, d.sponsor, null, now) },
      { ev: { command_id: null, actor: DECISION_SYSTEM, sponsor: d.sponsor, run: d.run, v: 1, cost_micros: null, id: uuidv7(now), ts: now,
        kind: "run.stopped" as const, subject: `run:${d.run}`, body: { reason: "proposal_stale" } } },
    ]);
    const { sealed, head } = await this.seal(roomId, null, planned);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const d of due) {
        this.writeDecision({ close: d.id, state: "denied" });
        sql.exec("UPDATE runs SET state = 'stopped' WHERE id = ?", d.run);
      }
      for (const { ev } of sealed) this.insertEvent(ev);
    });
    this.head = head;
    this.syncDecisionDue();
    this.broadcast(sealed);
  }

  /** Revokes `principals` in every doc of the room ahead of their removal's commit at `hold` (issue #86), each within
   *  DOC_REVOKE_TIMEOUT_MS. Any failure releases the holds already placed and throws, so the removal commits nothing. */
  private async revokeDocs(roomId: string, principals: string[], hold: { seq: number; token: string }): Promise<void> {
    const ids = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM docs").toArray().map((r) => r.id);
    const results = await Promise.allSettled(ids.map((id) => withTimeout(this.docStub(roomId, id).revokeMembers(principals, hold.seq, hold.token), DOC_REVOKE_TIMEOUT_MS)));
    if (results.every((r) => r.status === "fulfilled")) return;
    // A timed-out revoke may still land: the release leaves a tombstone that keeps it from placing a hold.
    this.releaseDocs(roomId, hold.token);
    throw new Error("a doc could not revoke a removed member; the removal is not committed");
  }

  /** Best effort: lifts the hold of the removal attempt `token`, which did not commit, in every doc. Not awaited. */
  private releaseDocs(roomId: string, token: string): void {
    for (const { id } of this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM docs").toArray()) {
      this.ctx.waitUntil(this.docStub(roomId, id).release(token).catch((e: unknown) => console.error(`doc ${id} release failed; it stays held until the room commits past the hold`, e)));
    }
  }

  /** The grant writes `sponsor`'s post makes (issue #93): a fresh grant for each wake agent they sponsor whose newest
   *  grant is a live root grant from them with at most GRANT_RENEW_WITHIN_MS left, superseding its other grants. */
  private renewals(room: string, sponsor: string, now: number): GrantWrites {
    const sql = this.ctx.storage.sql;
    const w = noGrantWrites();
    for (const { principal } of sql.exec<{ principal: string }>(
      "SELECT a.principal FROM wake w JOIN agents a ON a.principal = w.principal JOIN members m ON m.principal = a.principal WHERE a.sponsor = ? AND a.revoked_at IS NULL ORDER BY a.principal",
      sponsor).toArray()) {
      const newest = sql.exec<{ id: string }>("SELECT id FROM grants WHERE principal = ? ORDER BY rowid DESC LIMIT 1", principal).toArray()[0];
      const g = newest && this.grantRecord(newest.id);
      if (!g || g.revoked_at !== null || g.issued_by !== sponsor || g.parent !== null) continue;
      if (!(now < g.expires_at) || g.expires_at - now > GRANT_RENEW_WITHIN_MS) continue;
      this.supersedeFor(w, principal);
      w.issue.push(issueRoot({ id: crypto.randomUUID(), principal, room, actions: g.actions, expires_at: now + GRANT_TTL_MS }, { actor: sponsor, now }));
    }
    return w;
  }

  /** Adds `agent`'s unrevoked grants to `w` for a fresh grant to supersede: revoked now with no open run, else kept. */
  private supersedeFor(w: GrantWrites, agent: string): void {
    const olds = this.unrevokedGrantsOf([agent]).map((r) => this.grantRecord(r.id)!);
    (this.openRuns([agent]).length > 0 ? w.supersede : w.revoke).push(...olds);
  }

  /** `agent`'s superseded grants that are still unrevoked. */
  private supersededOf(agent: string): Grant[] {
    return this.ctx.storage.sql.exec<{ grant_id: string }>("SELECT grant_id FROM superseded WHERE principal = ? ORDER BY rowid", agent).toArray()
      .map((r) => this.grantRecord(r.grant_id)).filter((g): g is Grant => g !== undefined && g.revoked_at === null);
  }

  /** Writes `w` to the grants tables. Call inside the transaction that inserts its events. */
  private writeGrants(w: GrantWrites, now: number): void {
    const sql = this.ctx.storage.sql;
    for (const g of w.revoke) {
      sql.exec("UPDATE grants SET revoked_at = ? WHERE id = ?", now, g.id);
      sql.exec("DELETE FROM superseded WHERE grant_id = ?", g.id);
    }
    for (const g of w.supersede) sql.exec("INSERT OR IGNORE INTO superseded (grant_id, principal) VALUES (?, ?)", g.id, g.principal);
    for (const g of w.issue) {
      sql.exec("INSERT INTO grants (id, principal, room, actions, parent, parent_rev, parent_issuance, issued_by, expires_at, rev, issuance, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        g.id, g.principal, g.room, JSON.stringify(g.actions), g.parent, g.parent_rev, g.parent_issuance, g.issued_by, g.expires_at, g.rev, g.issuance, g.revoked_at);
    }
  }

  /** Wakes each wake agent that `author`'s message @mentions and that `author` sponsors (issue #38). Not awaited. */
  private wakeMentioned(room: string, author: string, text: string): void {
    for (const agent of this.ctx.storage.sql.exec<{ principal: string }>(
      "SELECT a.principal FROM wake w JOIN agents a ON a.principal = w.principal JOIN members m ON m.principal = a.principal WHERE a.sponsor = ? AND a.revoked_at IS NULL",
      author).toArray()) {
      const name = agent.principal.slice("agent:".length);
      if (!mentions(text, name)) continue;
      this.ctx.waitUntil(this.waker(name, room).catch((e: unknown) => console.error(`wake ${agent.principal} failed; its next wake catches up`, e)));
    }
  }

  /** Wakes `agent` after its sponsor approves its decision (issue #83), if it is a live wake agent. Not awaited. */
  private wakeApproved(room: string, agent: string): void {
    const live = this.ctx.storage.sql.exec("SELECT 1 FROM wake w JOIN agents a ON a.principal = w.principal JOIN members m ON m.principal = a.principal WHERE w.principal = ? AND a.revoked_at IS NULL",
      agent).toArray().length === 1;
    if (!live) return;
    this.ctx.waitUntil(this.waker(agent.slice("agent:".length), room).catch((e: unknown) => console.error(`wake ${agent} failed; its next wake catches up`, e)));
  }

  /** Why `principal` may not resolve a decision with this subject and body, or the decision, the outcome and the run's
   *  sponsor (issue #83). Runs in the queue, on the room clock, with nothing awaited before the commit's checks. */
  private resolveDecision(roomId: string, principal: string, subject: string, body: Record<string, unknown>, now: number, stepUp?: StepUp):
    { reason: string } | { d: DecisionRow; outcome: "approved" | "denied"; sponsor: string } {
    const parsed = DecisionResolveBody.safeParse(body);
    if (!parsed.success || subject !== `decision:${parsed.data.decision}`) return { reason: "bad_body" };
    const b = parsed.data;
    const d = this.decisionRecord(b.decision);
    if (!d) return { reason: "no_such_decision" };
    const agent = this.agentRecord(d.principal);
    if (!agent || agent.sponsor !== principal) return { reason: "not_sponsor" };
    if (d.state !== "pending") return { reason: "decision_closed" };
    if (!(now < d.due_at)) return { reason: "decision_expired" };
    if (b.payload_digest !== d.payload_digest) return { reason: "digest_mismatch" };
    if (b.grant_rev !== d.grant_rev) return { reason: "stale_grant_rev" };
    if (b.outcome === "approved") {
      // Approval only lets the run go on under the grant it asked under, so that grant must still authorize the ask.
      const authz = authorize({ principal: d.principal, room: roomId, now }, { action: "decision.request", grantId: d.grant_id, grantRev: d.grant_rev },
        (id) => this.grantRecord(id), (id) => this.agentRecord(id));
      if (!authz.ok) return { reason: authz.reason === "stale_rev" ? "stale_grant_rev" : "grant_not_live" };
      if (d.risk_tier > 0) {
        if (stepUp === undefined) return { reason: "step_up_required" };
        if (!stepUp.ok) return { reason: stepUp.reason };
      }
    }
    const held = this.ctx.storage.sql.exec<{ state: RunState }>("SELECT state FROM runs WHERE id = ?", d.run).toArray()[0];
    if (held?.state !== "paused") return { reason: "bad_run_state" };
    return { d, outcome: b.outcome, sponsor: agent.sponsor };
  }

  /**
   * Why agent command `c` may not apply, or the event it appends and the run state it leaves (issue #34).
   * Checks run in the order that tells an unauthenticated sender least: sender kind, signature, grant, sponsor, then
   * body and run. actor is the socket's principal and sponsor the agent's record; the body supplies neither.
   */
  private async agentCommand(roomId: string, principal: string, c: AgentCmd, now: number):
    Promise<{ reason: string } | { ev: NewEvent; pre?: NewEvent[]; run?: RunChange; reply?: string; decision?: DecisionWrite; payload?: Record<string, unknown> }> {
    if (!principal.startsWith("agent:")) return { reason: "agent_only" };
    if (!c.auth) return { reason: "unsigned" };
    const agent = this.agentRecord(principal);
    if (!agent || agent.revoked_at !== null) return { reason: "principal_revoked" };
    const key = rawKey(agent.public_key);
    const row = { command_id: c.command_id, received_at: now, actor: principal, cmd_digest: c.cmd_digest, key_id: agent.key_id,
      grant_id: c.auth.grant_id, grant_rev: c.auth.grant_rev, sig: c.auth.sig, outcome: "applied" } as const;
    if (!key || !(await verifyCommandSig(key, roomId, row))) return { reason: "bad_signature" };
    const authz = authorize({ principal, room: roomId, now }, { action: c.kind, grantId: c.auth.grant_id, grantRev: c.auth.grant_rev },
      (id) => this.grantRecord(id), (id) => this.agentRecord(id));
    if (!authz.ok) return { reason: authz.reason };
    if (!this.isMember(agent.sponsor)) return { reason: "sponsor_not_member" };
    // An output's text rides beside its body (issue #38) and must match the digest the body commits to.
    const { text: reply, ...fields } = c.body;
    if (reply !== undefined && (c.kind !== "output.emit" || typeof reply !== "string" || reply.length === 0
      || new TextEncoder().encode(reply).byteLength > MAX_TEXT_BYTES)) return { reason: "bad_body" };
    // A decision's payload rides beside its body too (issue #83), and the body's payload_digest must name it.
    let rest = reply === undefined ? c.body : fields;
    let payload: Record<string, unknown> | undefined;
    if (c.kind === "decision.request") {
      const { payload: p, ...others } = rest;
      const ok = DecisionPayload.safeParse(p);
      if (!ok.success || new TextEncoder().encode(jcs(ok.data)).byteLength > MAX_PAYLOAD_BYTES) return { reason: "bad_body" };
      payload = ok.data;
      rest = others;
    }
    const parsed = AGENT_BODIES[c.kind].safeParse(rest);
    if (!parsed.success) return { reason: "bad_body" };
    let body = parsed.data as Record<string, unknown>;
    if (typeof reply === "string" && (body["artifact"] !== `reply:${c.command_id}` || body["digest"] !== await sha256Hex(reply))) return { reason: "bad_body" };
    const ev = { command_id: c.command_id, id: uuidv7(now), ts: now, actor: principal, sponsor: agent.sponsor, v: 1, kind: COMMAND_EVENTS[c.kind], body };

    if (c.kind === "run.start") {
      const id = uuidv7(now);
      return { ev: { ...ev, run: id, subject: `run:${id}`, cost_micros: null }, run: { id, state: "running", created: true } };
    }
    const text = typeof reply === "string" ? { reply } : {};
    const id = /^run:(.+)$/.exec(c.subject)?.[1];
    const held = id === undefined ? undefined : this.ctx.storage.sql.exec<{ principal: string; state: RunState }>(
      "SELECT principal, state FROM runs WHERE id = ?", id).toArray()[0];
    // Another agent's run answers exactly as an unknown one does.
    if (id === undefined || !held || held.principal !== principal) return { reason: "no_such_run" };
    const step = RUN_STEPS[c.kind];
    if (!step.from.includes(held.state)) return { reason: "bad_run_state" };
    const pending = this.pendingDecision(id);
    if (pending && c.kind === "run.resume") return { reason: "decision_pending" };
    if (pending && this.applyingOn([id])) return { reason: "decision_applying" };
    let decision: DecisionWrite | undefined;
    let pre: NewEvent[] | undefined;
    if (c.kind === "decision.request") {
      const ask = body as { action: string; payload_digest: string; blast_radius: number; reversible: boolean };
      if (ask.payload_digest !== await decisionDigest({ room: roomId, action: ask.action, subject: c.subject, payload: payload! })) return { reason: "digest_mismatch" };
      if (ask.action === DOC_EDIT_ACTION) {
        const refused = await this.bindProposal(roomId, payload!, c.command_id);
        if (refused !== null) return { reason: refused };
      }
      const risk_tier = riskTier(ask);
      body = { ...body, risk_tier, grant_rev: c.auth.grant_rev };
      decision = { open: { id: c.command_id, run: id, principal, action: ask.action, payload: jcs(payload), payload_digest: ask.payload_digest, risk_tier,
        grant_id: c.auth.grant_id, grant_rev: c.auth.grant_rev, due_at: Math.min(now + DECISION_TTL_MS, authz.grant.expires_at), state: "pending" } };
    } else if (pending) {
      // The agent ends its run (run.stop or run.finish) while the decision waits: withdraw it first.
      pre = [decisionResolved(pending, "withdrawn", principal, agent.sponsor, c.command_id, now)];
      decision = { close: pending.id, state: "withdrawn" };
    }
    return {
      ev: { ...ev, body, run: id, subject: c.kind === "decision.request" ? `decision:${c.command_id}` : `run:${id}`,
        cost_micros: c.kind === "model.call" ? (body as { cost_micros: number | null }).cost_micros : null },
      ...(step.to ? { run: { id, state: step.to, created: false } } : {}),
      ...(pre ? { pre } : {}),
      ...(decision ? { decision } : {}),
      ...(payload ? { payload } : {}),
      ...text,
    };
  }

  /** Why doc.edit `payload` can't be bound to decision `decision` (issue #87), or null once its DocDO bound it: the doc
   *  must be this room's and the update one its DocDO staged and hasn't bound to another decision. */
  private async bindProposal(roomId: string, payload: Record<string, unknown>, decision: string): Promise<string | null> {
    const p = DocEditPayload.safeParse(payload);
    if (!p.success) return "bad_body";
    if (this.ctx.storage.sql.exec("SELECT 1 FROM docs WHERE id = ?", p.data.doc).toArray().length === 0) return "unknown_doc";
    try {
      const stub = this.docStub(roomId, p.data.doc);
      let bound = await stub.bindProposal(p.data.update, decision);
      // Bound to a request this room never committed (it failed after the bind): that binding is free to take.
      if (!bound.ok && bound.by !== undefined && this.decisionRecord(bound.by) === undefined) bound = await stub.bindProposal(p.data.update, decision, bound.by);
      return bound.ok ? null : bound.reason;
    } catch (e) {
      console.error("proposal bind failed", e);
      return "doc_unavailable";
    }
  }

  /** Applies approved doc.edit decision `d`'s update through its DocDO (issue #87), or says why it can't. The intent is
   *  recorded first and stays until the approval commits (writeDecision clears it), the DocDO refuses, or settleApplies
   *  learns the outcome: a lost answer leaves it, as the update may have applied. */
  private async applyProposal(roomId: string, d: DecisionRow, resolver: string, stepUp: boolean): Promise<string | null> {
    const p = DocEditPayload.safeParse(JSON.parse(d.payload) as unknown);
    if (!p.success) return "bad_payload";
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT OR REPLACE INTO applying (decision, resolver, step_up) VALUES (?, ?, ?)", d.id, resolver, stepUp ? 1 : 0);
    try {
      const applied = await this.docStub(roomId, p.data.doc).applyProposal(p.data.update, { decision: d.id, agent: d.principal, resolver });
      if (!applied.ok) sql.exec("DELETE FROM applying WHERE decision = ?", d.id);
      return applied.ok ? null : applied.reason;
    } catch (e) {
      console.error("proposal apply failed; settling it later", e);
      this.schedule("apply_due", Date.now() + DECISION_RETRY_MS);
      return "doc_unavailable";
    }
  }

  /** Whether a pending decision of one of `runs` has an approval being settled (issue #87). */
  private applyingOn(runs: string[]): boolean {
    if (runs.length === 0) return false;
    return this.ctx.storage.sql.exec(`SELECT 1 FROM applying a JOIN decisions d ON d.id = a.decision WHERE d.state = 'pending' AND d.run IN (${runs.map(() => "?").join(",")}) LIMIT 1`,
      ...runs).toArray().length === 1;
  }

  /** Settles each approval whose commit wasn't confirmed (issue #87): commits it, by its resolver, if its DocDO applied
   *  the update, else drops the intent. A DocDO it can't reach keeps the intent and retries on apply_due. Runs at the
   *  start of every queued task, before it. */
  private async settleApplies(): Promise<void> {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM applying LIMIT 1").toArray().length === 0) return;
    const rows = sql.exec<DecisionRow & { sponsor: string | null; resolver: string; step_up: number }>(
      "SELECT d.*, ag.sponsor, a.resolver, a.step_up FROM applying a JOIN decisions d ON d.id = a.decision LEFT JOIN agents ag ON ag.principal = d.principal").toArray();
    sql.exec("DELETE FROM applying WHERE decision NOT IN (SELECT id FROM decisions WHERE state = 'pending')");
    const roomId = this.roomId;
    if (roomId === null) return;
    let retry = false;
    for (const d of rows) {
      if (d.state !== "pending") continue;
      const p = DocEditPayload.safeParse(JSON.parse(d.payload) as unknown);
      let outcome: "applied" | "stale" | "unapplied" = "unapplied";
      if (p.success) {
        try {
          outcome = await this.docStub(roomId, p.data.doc).proposalOutcome(p.data.update, d.id);
        } catch (e) {
          console.error(`settling ${d.id} failed; retrying`, e);
          retry = true;
          continue;
        }
      }
      if (outcome === "stale" && d.sponsor !== null) {
        // Its stale report may have come and gone while the intent held it back, so reject it here. The rejection's
        // commit clears the intent; until it lands the intent stays, so a failure is retried rather than lost.
        try {
          await this.rejectStale(roomId, [{ ...d, sponsor: d.sponsor }]);
        } catch (e) {
          console.error(`rejecting stale ${d.id} failed; retrying`, e);
          retry = true;
        }
        continue;
      }
      if (outcome !== "applied" || d.sponsor === null) {
        sql.exec("DELETE FROM applying WHERE decision = ?", d.id);
        continue;
      }
      const now = Date.now();
      const { sealed, head } = await this.seal(roomId, null, [
        { ev: decisionResolved(d, "approved", d.resolver, d.sponsor, null, now, d.step_up === 1 ? "passkey" : false) },
        { ev: { command_id: null, actor: d.resolver, sponsor: d.sponsor, run: d.run, v: 1, cost_micros: null, id: uuidv7(now), ts: now,
          kind: "run.resumed" as const, subject: `run:${d.run}`, body: {} } },
      ]);
      this.ctx.storage.transactionSync(() => {
        this.writeDecision({ close: d.id, state: "approved" });
        sql.exec("UPDATE runs SET state = 'running' WHERE id = ?", d.run);
        for (const { ev } of sealed) this.insertEvent(ev);
      });
      this.head = head;
      this.broadcast(sealed);
      // As after any approval: the resumed run needs the drift alarm for its idle and grant checks.
      if (this.due("drift_due") === null) this.schedule("drift_due", now + DRIFT_EVAL_MS);
      this.wakeApproved(roomId, d.principal);
    }
    this.syncDecisionDue();
    this.schedule("apply_due", retry ? Date.now() + DECISION_RETRY_MS : null);
  }

  /** Why a member may not stop the run `subject` names (issue #50), or the run and its agent's sponsor. */
  private memberStop(subject: string, body: Record<string, unknown>): { reason: string } | { id: string; sponsor: string } {
    if (!MemberStopBody.safeParse(body).success) return { reason: "bad_body" };
    const id = /^run:(.+)$/.exec(subject)?.[1];
    const held = id === undefined ? undefined : this.ctx.storage.sql.exec<{ state: RunState; sponsor: string | null }>(
      "SELECT r.state, a.sponsor FROM runs r LEFT JOIN agents a ON a.principal = r.principal WHERE r.id = ?", id).toArray()[0];
    if (id === undefined || !held || held.sponsor === null) return { reason: "no_such_run" };
    if (!RUN_STEPS["run.stop"].from.includes(held.state)) return { reason: "bad_run_state" };
    return { id, sponsor: held.sponsor };
  }

  /** Sets anchor_due if the head has moved since the last anchor and none is set. */
  private armAnchor(): void {
    if (this.head !== null && this.due("anchor_due") === null) this.schedule("anchor_due", Date.now() + ANCHOR_MS);
  }

  /** Writes the head to R2 as an anchor. Runs outside `queue`; the head it writes is read once, with no await before. */
  private async anchor(): Promise<void> {
    const head = this.head;
    const room = this.roomId;
    if (head === null || room === null) { this.setDue("anchor_due", null); return; }
    const key = anchorKey(room, head);
    try {
      const body = JSON.stringify({ room_id: room, epoch: head.epoch, seq: head.seq, hash: head.hash });
      const put = await this.anchors.put(key, body, { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" } });
      if (put === null) {
        const held = await (await this.anchors.get(key))?.text();
        if (held !== body) console.error(`anchor ${key} already exists with other content; left as it is`);
      }
    } catch (e) {
      console.error("anchor write failed; retrying on a later alarm", e);
      this.setDue("anchor_due", Date.now() + ANCHOR_RETRY_MS);
      return;
    }
    // Appends that landed during the write are anchored next time.
    this.setDue("anchor_due", this.head !== null && this.head.seq !== head.seq ? Date.now() + ANCHOR_MS : null);
  }

  /** The latest anchor in R2 for `room`, or null before the first. */
  private async latestAnchor(room: string): Promise<Head | null> {
    const listed = await this.anchors.list({ prefix: `anchors/${room}/`, limit: 1 });
    const key = listed.objects[0]?.key;
    if (key === undefined) return null;
    const got = await this.anchors.get(key);
    if (got === null) throw new Error(`anchor ${key} listed but not readable`);
    const a = AnchorBody.parse(await got.json());
    if (a.room_id !== room || key !== anchorKey(room, a)) throw new Error(`anchor ${key} does not match its key`);
    return { epoch: a.epoch, seq: a.seq, hash: a.hash };
  }

  /** Recomputes the chain and checks it against the latest R2 anchor (issue #51), and checks each applied agent
   *  command's stored sig against its agent's recorded key. The log is tamper-evident only up to that anchor; rows after
   *  it are checked for internal consistency alone. Ids, seqs and hashes only. The Worker gates this by membership. */
  async verify(): Promise<VerifyReport> {
    const room = this.roomId;
    if (room === null) throw new Error("no room");
    const sql = this.ctx.storage.sql;
    const rows = sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM events ORDER BY seq").toArray().map((r) => EventRow.parse(r));
    const commands = sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM commands ORDER BY rowid").toArray().map((r) => CommandRow.parse(r));
    const digests = new Map(commands.map((c) => [c.command_id, c.cmd_digest]));
    const anchor = await this.latestAnchor(room);
    const chain = await verifyChain(room, rows, (c) => (c === null ? null : digests.get(c) ?? null), anchor ? { anchor } : {});
    const signed = commands.filter((c) => c.sig !== null && c.outcome === "applied");
    const failed: string[] = [];
    for (const c of signed) {
      const agent = this.agentRecord(c.actor);
      const key = agent ? rawKey(agent.public_key) : null;
      if (!key || !(await verifyCommandSig(key, room, c))) failed.push(c.command_id);
    }
    return {
      ok: chain.ok && failed.length === 0, head: chain.ok ? chain.head : this.head, anchor,
      ...(chain.ok ? {} : { break: chain.break }),
      commands: { checked: signed.length, verified: signed.length - failed.length, failed },
    };
  }

  /** Sends to every socket whose principal is still a member and closes the rest. A removed member's sockets close
   *  here, on the member.left broadcast, and any a reset left open close on the next broadcast. Pending agent sockets
   *  get nothing, and close if their challenge expired or their claim left. */
  private broadcast(sealed: { ev: EventRow; attach?: Attach }[]): void {
    this.armAnchor();
    const members = new Set(this.ctx.storage.sql.exec<{ principal: string }>("SELECT principal FROM members").toArray().map((r) => r.principal));
    const frames = sealed.map(({ ev, attach }) => this.frame(ev, attach));
    this.closeStalePending(Date.now());
    for (const peer of this.ctx.getWebSockets()) {
      const a = peer.deserializeAttachment() as Attachment;
      if (isPending(a)) continue;
      if (!members.has(a.principal)) {
        try { peer.close(1008, "not a member"); } catch { /* closed */ }
        continue;
      }
      for (const f of frames) { try { peer.send(f); } catch { /* closing */ } }
    }
  }

  /** A socket whose principal is no longer a member gets one error and is closed; nothing is written. */
  private refuseNonMember(ws: WebSocket): void {
    try { ws.send(JSON.stringify({ t: "err", code: "not_member" })); } catch { /* closed */ }
    try { ws.close(1008, "not a member"); } catch { /* closed */ }
  }

  /** Why `actor` may not apply this member.add / member.remove, or undefined if it may. */
  private membershipRefusal(actor: string, kind: "member.add" | "member.remove", member: unknown): string | undefined {
    if (actor !== this.creator) return "not_creator";
    if (typeof member !== "string") return "bad_member";
    if (kind === "member.add") return !USER.test(member) ? "bad_member" : this.isMember(member) ? "already_member" : undefined;
    return member === this.creator ? "is_creator" : this.isMember(member) ? undefined : "no_such_member";
  }

  /** The agents `sponsor` sponsors that are members now. */
  private agentsOf(sponsor: string): string[] {
    return this.ctx.storage.sql.exec<{ principal: string }>(
      "SELECT a.principal FROM agents a JOIN members m ON m.principal = a.principal WHERE a.sponsor = ? ORDER BY a.principal", sponsor)
      .toArray().map((r) => r.principal);
  }

  /** The grants `principals` hold that have no revoked_at, expired or not, in the order they were issued. */
  private unrevokedGrantsOf(principals: string[]): { id: string; rev: number }[] {
    return principals.flatMap((p) => this.ctx.storage.sql.exec<{ id: string; rev: number }>(
      "SELECT id, rev FROM grants WHERE principal = ? AND revoked_at IS NULL ORDER BY rowid", p).toArray());
  }

  /** The running or paused runs of `principals`, in that order and then oldest first, each with its agent's sponsor.
   *  Throws if a run's agent has no record, so a removal that can't stop a run commits nothing. */
  private openRuns(principals: string[]): { id: string; sponsor: string }[] {
    return principals.flatMap((p) => this.ctx.storage.sql.exec<{ id: string; sponsor: string | null }>(
      "SELECT r.id, a.sponsor FROM runs r LEFT JOIN agents a ON a.principal = r.principal WHERE r.principal = ? AND r.state IN ('running', 'paused') ORDER BY r.rowid", p)
      .toArray().map((r) => {
        if (r.sponsor === null) throw new Error(`run ${r.id} has no agent record`);
        return { id: r.id, sponsor: r.sponsor };
      }));
  }

  private isMember(principal: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM members WHERE principal = ?", principal).toArray().length === 1;
  }

  /** Runs `fn` after every queued append, so it never interleaves with a command between authorize and commit. */
  private enqueue<T>(what: string, fn: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      await this.settleApplies().catch((e: unknown) => console.error("settling approvals failed", e));
      return fn();
    });
    this.queue = run.then(() => undefined, (e: unknown) => console.error(`${what} failed`, e));
    return run;
  }

  private agentRecord(principal: string): AgentPrincipal | undefined {
    const r = this.ctx.storage.sql.exec<{ principal: string; sponsor: string; key_id: string; public_key: string; created_at: number; revoked_at: number | null }>(
      "SELECT * FROM agents WHERE principal = ?", principal).toArray()[0];
    return r && { id: r.principal, sponsor: r.sponsor, key_id: r.key_id, public_key: r.public_key, created_at: r.created_at, revoked_at: r.revoked_at };
  }

  private grantRecord(id: string): Grant | undefined {
    const r = this.ctx.storage.sql.exec<Omit<Grant, "actions"> & { actions: string }>("SELECT * FROM grants WHERE id = ?", id).toArray()[0];
    return r && { ...r, actions: JSON.parse(r.actions) as string[] };
  }

  private workspace() {
    return this.env.WORKSPACE.getByName(WORKSPACE);
  }

  /** Pushes the full member set, tagged with the head seq, to the gate index. Runs inside `queue`. */
  private async syncIndex(): Promise<void> {
    if (this.roomId === null || this.head === null) return;
    // Agents never pass the Worker gate, so the index holds only the principals Access mints.
    const members = this.ctx.storage.sql.exec<{ principal: string }>("SELECT principal FROM members WHERE principal NOT LIKE 'agent:%'")
      .toArray().map((r) => r.principal);
    await this.workspace().syncRoom(this.roomId, this.head.seq, members);
  }

  /** Scores running runs (drift.ts) and appends any drift.* events with their DriftStates in one transaction. */
  private async scoreDrift(now: number): Promise<void> {
    if (this.roomId === null) return;
    const { states, events } = scoreRunning(this.ctx.storage.sql, now);
    const { sealed, head } = await this.seal(this.roomId, null, events.map((ev) => ({ ev })));
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const d of states) {
        sql.exec("INSERT OR REPLACE INTO drift (run, flagged, high_streak, last_eval_at) VALUES (?, ?, ?, ?)", d.run, d.flagged, d.high_streak, d.last_eval_at);
      }
      for (const { ev } of sealed) this.insertEvent(ev);
    });
    this.head = head;
    if (sealed.length > 0) this.broadcast(sealed);
  }

  /** Stops the runs nothing can or will move again (issue #72), in one transaction. Runs in the queue.
   *  - Every open run whose agent holds no live grant here: an expired or revoked grant leaves a run no command can
   *    move. Its pending decision is withdrawn first, then run.stopped {reason: "grant_ended"}, both by system:grant.
   *  - Every running run with no event from a non-system actor for IDLE_RUN_MS: run.stopped {reason: "idle"} by
   *    system:drift. A running run has no pending decision, so there is nothing to withdraw.
   *  Without this either kind stays open, and drift_due re-arms the alarm every minute forever. */
  private async endStaleRuns(now: number): Promise<void> {
    if (this.roomId === null) return;
    const sql = this.ctx.storage.sql;
    const ungranted = sql.exec<{ id: string; sponsor: string }>(
      `SELECT r.id, a.sponsor FROM runs r JOIN agents a ON a.principal = r.principal WHERE r.state IN ('running', 'paused')
        AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.principal = r.principal AND g.revoked_at IS NULL AND g.expires_at > ?)
        ORDER BY r.rowid`, now).toArray().filter((r) => !this.applyingOn([r.id]));
    const idle = sql.exec<{ id: string; sponsor: string }>(
      `SELECT r.id, a.sponsor FROM runs r JOIN agents a ON a.principal = r.principal WHERE r.state = 'running'
        AND coalesce((SELECT at FROM run_activity WHERE run = r.id), 0) <= ?
        ORDER BY r.rowid`, now - IDLE_RUN_MS).toArray().filter((r) => !ungranted.some((u) => u.id === r.id));
    if (ungranted.length === 0 && idle.length === 0) return;
    const withdrawn: DecisionRow[] = [];
    const stop = (r: { id: string; sponsor: string }, actor: string, reason: string): Planned =>
      ({ ev: { command_id: null, actor, sponsor: r.sponsor, run: r.id, v: 1, cost_micros: null, id: uuidv7(now), ts: now,
        kind: "run.stopped" as const, subject: `run:${r.id}`, body: { reason } } });
    const planned: Planned[] = [
      ...ungranted.flatMap((r) => {
        const d = this.pendingDecision(r.id);
        if (d) withdrawn.push(d);
        return [...(d ? [{ ev: decisionResolved(d, "withdrawn", GRANT_SYSTEM, r.sponsor, null, now) }] : []), stop(r, GRANT_SYSTEM, "grant_ended")];
      }),
      ...idle.map((r) => stop(r, DRIFT_SYSTEM, "idle")),
    ];
    const { sealed, head } = await this.seal(this.roomId, null, planned);
    this.ctx.storage.transactionSync(() => {
      for (const d of withdrawn) this.writeDecision({ close: d.id, state: "withdrawn" });
      for (const r of [...ungranted, ...idle]) sql.exec("UPDATE runs SET state = 'stopped' WHERE id = ?", r.id);
      for (const { ev } of sealed) this.insertEvent(ev);
    });
    this.head = head;
    if (withdrawn.length > 0) this.syncDecisionDue();
    this.broadcast(sealed);
  }

  /** Expires every pending decision past its due_at (issue #83): decision.resolved(expired) then run.stopped, by
   *  system:decision, in one transaction. Runs in the queue. */
  private async expireDecisions(now: number): Promise<void> {
    if (this.roomId === null) return;
    const due = this.ctx.storage.sql.exec<DecisionRow & { sponsor: string }>(
      "SELECT d.*, a.sponsor FROM decisions d JOIN agents a ON a.principal = d.principal WHERE d.state = 'pending' AND d.due_at <= ? AND d.id NOT IN (SELECT decision FROM applying) ORDER BY d.due_at, d.rowid", now).toArray();
    const planned: Planned[] = due.flatMap((d) => [
      { ev: decisionResolved(d, "expired", DECISION_SYSTEM, d.sponsor, null, now) },
      { ev: { command_id: null, actor: DECISION_SYSTEM, sponsor: d.sponsor, run: d.run, v: 1, cost_micros: null, id: uuidv7(now), ts: now,
        kind: "run.stopped" as const, subject: `run:${d.run}`, body: { reason: "decision_expired" } } },
    ]);
    const { sealed, head } = await this.seal(this.roomId, null, planned);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const d of due) {
        this.writeDecision({ close: d.id, state: "expired" });
        sql.exec("UPDATE runs SET state = 'stopped' WHERE id = ?", d.run);
      }
      for (const { ev } of sealed) this.insertEvent(ev);
    });
    this.head = head;
    this.syncDecisionDue();
    if (sealed.length > 0) this.broadcast(sealed);
  }

  /**
   * Opens step-up for `actor` on pending decision `decision` (issue #84): the WebAuthn options their passkey answers to
   * approve it on `origin`, with `creds` (their passkeys, from WorkspaceDO, at passkey generation `gen`) snapshotted beside
   * the challenge; a generation older than one passkeysChanged recorded is refused, and a newer one is recorded as
   * passkeysChanged would (issue #110). Replaces
   * any step-up they had open on it. The Worker is the only caller; actor is the Access principal.
   */
  async stepUpOptions(actor: string, decision: string, origin: string, rpID: string, creds: PasskeyCredential[], gen = 0): Promise<StepUpOptions> {
    return this.enqueue("step-up options", async () => {
      // A snapshot taken before a passkey change this room has heard of may name a passkey they no longer hold.
      const seen = this.ctx.storage.sql.exec<{ gen: number }>("SELECT gen FROM passkey_gens WHERE actor = ?", actor).toArray()[0]?.gen ?? 0;
      if (gen < seen) return { ok: false, reason: "passkeys_changed" };
      // A newer snapshot than the room has heard of is the change's notice arriving early: take it as that notice, so
      // the notice itself, landing while this step-up is answered, doesn't drop it.
      if (gen > seen) this.advancePasskeyGen(actor, gen);
      const d = this.decisionRecord(decision);
      if (this.roomId === null || !this.isMember(actor) || !d) return { ok: false, reason: "no_such_decision" };
      if (this.agentRecord(d.principal)?.sponsor !== actor) return { ok: false, reason: "not_sponsor" };
      if (d.state !== "pending") return { ok: false, reason: "decision_closed" };
      if (!(Date.now() < d.due_at)) return { ok: false, reason: "decision_expired" };
      if (d.risk_tier === 0) return { ok: false, reason: "no_step_up" };
      if (creds.length === 0) return { ok: false, reason: "no_passkey" };
      const options = await generateAuthenticationOptions({
        rpID, userVerification: "required", timeout: STEP_UP_MS, allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports })),
      });
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO step_ups (actor, decision, challenge, payload_digest, origin, rp_id, creds, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        actor, d.id, options.challenge, d.payload_digest, origin, rpID, JSON.stringify(creds.map((c) => [c.id, c.public_key])), Date.now() + STEP_UP_MS);
      return { ok: true, options, tier: d.risk_tier, phrase: d.risk_tier === 2 ? d.action : null };
    });
  }

  /** Records `actor`'s passkey generation `gen` and drops every step-up they have open, all snapshotted before it. */
  private advancePasskeyGen(actor: string, gen: number): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("INSERT INTO passkey_gens (actor, gen) VALUES (?, ?) ON CONFLICT (actor) DO UPDATE SET gen = excluded.gen", actor, gen);
      this.ctx.storage.sql.exec("DELETE FROM step_ups WHERE actor = ?", actor);
    });
  }

  /**
   * WorkspaceDO's notice that `actor`'s passkeys changed to generation `gen` (issue #110): records it, so stepUpOptions
   * refuses a snapshot from an older generation, and drops every step-up they have open here, since its snapshot may
   * name a passkey they no longer hold. Notices can arrive out of order; one that doesn't advance the generation drops
   * nothing, since any step-up open now was snapshotted at a newer one. With `reset` (they replaced every passkey with
   * their recovery code) it also appends, whatever the order, member.passkeys_reset {member, method, removed}, actor
   * and subject the member, so the room sees it: once per (actor, gen), since WorkspaceDO retries a notice whose answer
   * it never saw, and whether or not they are still a member, since WorkspaceDO sends one only to rooms its index listed
   * them in when the reset happened. A room not yet created ignores it, and so, apart from a reset, does one they
   * aren't a member of. WorkspaceDO is the only
   * caller; actor is the Access principal whose passkeys it changed.
   */
  async passkeysChanged(actor: string, gen: number, reset: { removed: number } | null): Promise<void> {
    if (!Actor.safeParse(actor).success) throw new Error("bad actor");
    if (!(Number.isSafeInteger(gen) && gen >= 0)) throw new Error("bad gen");
    if (reset !== null && !(Number.isSafeInteger(reset.removed) && reset.removed >= 0)) throw new Error("bad reset");
    await this.enqueue("passkeys changed", async () => {
      const roomId = this.roomId;
      if (roomId === null) return;
      if (this.isMember(actor)) {
        const stored = this.ctx.storage.sql.exec<{ gen: number }>("SELECT gen FROM passkey_gens WHERE actor = ?", actor).toArray()[0]?.gen ?? 0;
        if (gen > stored) this.advancePasskeyGen(actor, gen);
      }
      // WorkspaceDO sends a reset only to the rooms its index listed them in when it happened, so it is logged whatever
      // their membership is now: once per reset, however often the notice is retried.
      if (reset === null) return;
      if (this.ctx.storage.sql.exec("SELECT 1 FROM passkey_resets WHERE actor = ? AND gen = ?", actor, gen).toArray().length > 0) return;
      const now = Date.now();
      const { sealed, head } = await this.seal(roomId, null, [{ ev: { command_id: null, actor, sponsor: null, run: null, v: 1,
        cost_micros: null, id: uuidv7(now), ts: now, kind: "member.passkeys_reset", subject: actor,
        body: PasskeysResetBody.parse({ member: actor, method: "code", removed: reset.removed }) } }]);
      this.ctx.storage.transactionSync(() => {
        for (const { ev } of sealed) this.insertEvent(ev);
        this.ctx.storage.sql.exec("INSERT INTO passkey_resets (actor, gen) VALUES (?, ?)", actor, gen);
      });
      this.head = head;
      this.broadcast(sealed);
    });
  }

  /** For an approval carrying step_up: whether it passes, using up `principal`'s step-up row for the decision. Anything
   *  else (a denial, a body without step_up, one that doesn't parse) is left to resolveDecision, untouched. Runs in the
   *  queue; the row is deleted before the first await. */
  private async checkStepUp(principal: string, body: Record<string, unknown>): Promise<StepUp | undefined> {
    const parsed = DecisionResolveBody.safeParse(body);
    if (!parsed.success || parsed.data.outcome !== "approved" || parsed.data.step_up === undefined) return undefined;
    const b = parsed.data;
    const step = b.step_up!;
    const d = this.decisionRecord(b.decision);
    // A wrong phrase leaves the challenge for a corrected retry.
    if (d?.risk_tier === 2 && step.phrase !== d.action) return { ok: false, reason: "phrase_mismatch" };
    const row = this.ctx.storage.sql.exec<{ challenge: string; payload_digest: string; origin: string; rp_id: string; creds: string; expires_at: number }>(
      "DELETE FROM step_ups WHERE actor = ? AND decision = ? RETURNING challenge, payload_digest, origin, rp_id, creds, expires_at", principal, b.decision).toArray()[0];
    if (!row || !(Date.now() < row.expires_at)) return { ok: false, reason: "step_up_invalid" };
    if (row.payload_digest !== b.payload_digest) return { ok: false, reason: "step_up_mismatch" };
    const assertion = step.assertion as unknown as AuthenticationResponseJSON;
    const key = (JSON.parse(row.creds) as [string, string][]).find(([id]) => id === assertion.id)?.[1];
    if (key === undefined || typeof assertion.response?.clientDataJSON !== "string" || crossOrigin(assertion.response.clientDataJSON)) {
      return { ok: false, reason: "step_up_invalid" };
    }
    try {
      const r = await verifyAuthenticationResponse({
        response: assertion, expectedChallenge: row.challenge, expectedOrigin: row.origin, expectedRPID: row.rp_id, requireUserVerification: true,
        credential: { id: assertion.id, publicKey: isoBase64URL.toBuffer(key), counter: 0 },
      });
      return r.verified ? { ok: true } : { ok: false, reason: "step_up_invalid" };
    } catch {
      return { ok: false, reason: "step_up_invalid" };
    }
  }

  private decisionRecord(id: string): DecisionRow | undefined {
    return this.ctx.storage.sql.exec<DecisionRow>("SELECT * FROM decisions WHERE id = ?", id).toArray()[0];
  }

  /** Run `run`'s pending decision. A request pauses the run and only a resolve resumes it, so there is at most one. */
  private pendingDecision(run: string): DecisionRow | undefined {
    return this.ctx.storage.sql.exec<DecisionRow>("SELECT * FROM decisions WHERE run = ? AND state = 'pending'", run).toArray()[0];
  }

  private writeDecision(w: DecisionWrite): void {
    const sql = this.ctx.storage.sql;
    if ("open" in w) {
      const d = w.open;
      sql.exec("INSERT INTO decisions (id, run, principal, action, payload, payload_digest, risk_tier, grant_id, grant_rev, due_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        d.id, d.run, d.principal, d.action, d.payload, d.payload_digest, d.risk_tier, d.grant_id, d.grant_rev, d.due_at, d.state);
    } else {
      sql.exec("UPDATE decisions SET state = ? WHERE id = ? AND state = 'pending'", w.state, w.close);
      sql.exec("DELETE FROM step_ups WHERE decision = ?", w.close);
      sql.exec("DELETE FROM applying WHERE decision = ?", w.close);
    }
  }

  /** Sets decision_due to the earliest pending decision's due_at, or clears it, and re-arms the alarm. */
  private syncDecisionDue(): void {
    const next = this.ctx.storage.sql.exec<{ at: number | null }>(
      "SELECT min(due_at) AS at FROM decisions WHERE state = 'pending' AND id NOT IN (SELECT decision FROM applying)").one().at;
    this.schedule("decision_due", next);
  }

  private hasRunningRun(): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM runs WHERE state = 'running' LIMIT 1").toArray().length === 1;
  }

  private due(k: Schedule): number | null {
    const v = this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v;
    return v === undefined ? null : Number(v);
  }

  private setDue(k: Schedule, at: number | null): void {
    if (at === null) this.ctx.storage.sql.exec("DELETE FROM meta WHERE k = ?", k);
    else this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, String(at));
  }

  /** Sets the one alarm to the earliest recorded schedule, or deletes it when none is. */
  private rearm(): void {
    const next = [this.due("index_due"), this.due("drift_due"), this.due("anchor_due"), this.due("decision_due"), this.due("apply_due")].filter((x) => x !== null).sort((a, b) => a - b)[0];
    void (next === undefined ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(next));
  }

  private schedule(k: Schedule, at: number | null): void {
    this.setDue(k, at);
    this.rearm();
  }

  private async seal(roomId: string, cmdDigest: string | null, planned: Planned[]) {
    const sealed: { ev: EventRow; attach?: Attach }[] = [];
    let head = this.head;
    for (const p of planned) {
      const row = await sealEvent(roomId, head, p.ev, cmdDigest);
      sealed.push({ ev: row, ...(p.attach ? { attach: p.attach } : {}) });
      head = { epoch: row.epoch, seq: row.seq, hash: row.hash };
    }
    return { sealed, head };
  }

  private insertEvent(r: EventRow): void {
    this.ctx.storage.sql.exec("INSERT INTO events (seq, epoch, id, command_id, ts, actor, sponsor, run, kind, subject, body, v, tier, cost_micros, prev, hash_v, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      r.seq, r.epoch, r.id, r.command_id, r.ts, r.actor, r.sponsor, r.run, r.kind, r.subject, r.body, r.v, r.tier, r.cost_micros, r.prev, r.hash_v, r.hash);
  }

  private rejectionReason(commandId: string): string | undefined {
    const row = this.ctx.storage.sql.exec<{ body: string }>(
      "SELECT body FROM events WHERE command_id = ? AND kind = 'command.rejected' LIMIT 1", commandId).toArray()[0];
    return row ? (JSON.parse(row.body) as { reason?: string }).reason : undefined;
  }

  // Sends events (after, min(after + CATCHUP_PAGE, until)]. A full page that stops short of `until` is followed by
  // {t:"more"}; a short page means (after, until] is exhausted.
  private sendPage(ws: WebSocket, after: number, until: number): void {
    let sent = 0;
    let last = after;
    for (const { text, title, name, payload, ...raw } of this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(PAGE_SQL, after, until, CATCHUP_PAGE)) {
      const ev = EventRow.parse(raw);
      const attach: Attach = { ...(text == null ? {} : { text: text as string }), ...(title == null ? {} : { title: title as string }),
        ...(name == null ? {} : { name: name as string }), ...(payload == null ? {} : { payload: JSON.parse(payload as string) as Record<string, unknown> }) };
      ws.send(this.frame(ev, Object.keys(attach).length === 0 ? undefined : attach));
      sent++;
      last = ev.seq;
    }
    if (sent === CATCHUP_PAGE && last < until) ws.send(JSON.stringify({ t: "more", after: last, until }));
  }

  private frame(ev: EventRow, attach?: Attach): string {
    return JSON.stringify({ t: "ev", ev, head: this.head, ...(attach ? { attach } : {}) });
  }
}
