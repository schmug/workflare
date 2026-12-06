// What one admitted client can make wf-app store, send or load. Socket limits (issue #5) are enforced in RoomDO;
// room-creation limits (issue #16) in the Worker and WorkspaceDO.mintRoom; the replay and listing request-rate
// bounds below (issue #21) in WorkspaceDO, in memory like RATE_WINDOW: a liveness/cost bound, not a security
// invariant, so an eviction reset only shortens a burst, never lengthens one.

/** Largest inbound frame, in UTF-8 bytes. Larger frames get {t:"err",code:"frame_too_large"} and write nothing. */
export const MAX_FRAME_BYTES = 16 * 1024;

/** Longest message.post text, in UTF-8 bytes (issue #13), so it is the real limit whatever the script. Longer text is
 *  rejected with reason text_too_long. MAX_FRAME_BYTES - MAX_TEXT_BYTES = 4 KiB is left for the rest of the frame.
 *  The largest compact envelope the frame schema allows, with every other string at its maximum and escaped to 6
 *  bytes a unit, is under 3 KiB. JSON escaping inflates the text too: `"` and `\` take 2 bytes, control characters
 *  2 or 6. So text heavy in those can still get frame_too_large below MAX_TEXT_BYTES. */
export const MAX_TEXT_BYTES = 12 * 1024;

/** Largest payload a decision.request may ask approval for (issue #83), as JCS UTF-8 bytes. Larger is bad_body. */
export const MAX_PAYLOAD_BYTES = 4 * 1024;

/** At most RATE_LIMIT commands per principal per room in any RATE_WINDOW_MS; the next one closes its socket with 1013.
 *  Every frame of any type also counts, before it is parsed, against RATE_LIMIT + CATCHUP_RATE (issues #11, #12). */
export const RATE_LIMIT = 30;
export const RATE_WINDOW_MS = 10_000;

/** At most CONNECT_RATE WebSocket connects per principal per room in any CONNECT_WINDOW_MS (issue #11). */
export const CONNECT_RATE = 10;
export const CONNECT_WINDOW_MS = 60_000;

/** A pending agent socket must sign in within SIGNIN_WINDOW_MS of its challenge (issue #35); a later sign-in fails with
 *  1008, and the room closes expired pending sockets at the next agent connect or broadcast. Its one frame may be at
 *  most MAX_SIGNIN_BYTES. */
export const SIGNIN_WINDOW_MS = 30_000;
export const MAX_SIGNIN_BYTES = 1024;

/** Most events sent per catch-up round: on connect, then once per {t:"catchup"} frame. */
export const CATCHUP_PAGE = 256;

/** At most CATCHUP_RATE {t:"catchup"} requests per principal per room in any RATE_WINDOW_MS (issue #12), counted apart
 *  from commands' RATE_LIMIT. Over it: {t:"err",code:"catchup_rate_limited"} and no page. */
export const CATCHUP_RATE = 30;

/** Largest POST /rooms body, in bytes. The body is optional: {"name": <display name>}. */
export const MAX_CREATE_BODY_BYTES = 1024;

/** Longest room display name, in UTF-16 code units after NFC normalization and trimming. */
export const MAX_ROOM_NAME = 100;

/** Rooms one principal may create: ROOM_CREATE_RATE per ROOM_CREATE_WINDOW_MS, MAX_ROOMS_PER_CREATOR in all. M1 has
 *  no room deletion, so the total is lifetime; the rate keeps a retrying client from spending it in one burst.
 *  MAX_ROOMS_PER_CREATOR only counts a directory row that is confirmed (a `rooms` row exists) or still an
 *  unexpired reservation (issue #22, decision D); ROOM_CREATE_RATE counts every row regardless, since it bounds
 *  RoomDO instantiation rather than the lifetime total. */
export const MAX_ROOMS_PER_CREATOR = 50;
export const ROOM_CREATE_RATE = 10;
export const ROOM_CREATE_WINDOW_MS = 3_600_000;

/** How long an unconfirmed directory row (minted, but no `rooms` row yet) still reserves its creator's
 *  MAX_ROOMS_PER_CREATOR slot (issue #22). Past this, a create whose RoomDO.create never finished and was never
 *  retried stops counting; well past RoomDO's INDEX_RESYNC_MS (30 s) and the retrying client in web/src/api.ts's
 *  worst case (~3.5 s), so a create still legitimately in flight never expires. The directory row itself is never
 *  deleted: a late-finishing create, or a replay of its Idempotency-Key, still completes and re-confirms it. */
export const RESERVATION_GRACE_MS = 300_000;

/** Most rooms GET /rooms lists, newest first. Each one listed costs one RoomDO call for its display name. */
export const MAX_LISTED_ROOMS = 200;

/** Replays of a principal's own Idempotency-Key (issue #18) skip the creation limits above, so they get their own
 *  request-rate bound (issue #21): REPLAY_RATE per REPLAY_WINDOW_MS per creator, checked in WorkspaceDO.mintRoom
 *  before a replay ever reaches RoomDO.create's delete-and-reinsert into the membership index. The retrying
 *  client in web/src/api.ts sends at most 3 replays over about 3.5 s, far under this. */
export const REPLAY_RATE = 20;
export const REPLAY_WINDOW_MS = 10_000;

/** GET /rooms makes up to MAX_LISTED_ROOMS RoomDO.summary calls per request (issue #21): LIST_RATE per
 *  LIST_WINDOW_MS per principal, checked in WorkspaceDO before roomsOf runs. */
export const LIST_RATE = 20;
export const LIST_WINDOW_MS = 10_000;

/** Drift scoring on RoomDO's alarm (issue #37) reads at most DRIFT_RUNS_PER_ALARM running runs per alarm, least
 *  recently scored first, and the latest DRIFT_EVENTS_PER_RUN events of each: about 4,000 event rows a minute at most
 *  while a room has a running run. A run with more events is scored on that window only, which can only lower its
 *  score (less time without output, less spend and fewer repeats are visible), so a cap can delay a flag or hasten a
 *  clear, never cause a flag. At the plan's ~70 events per agent-hour the window covers about 3 hours; no-output saturates at 15 min. */
export const DRIFT_RUNS_PER_ALARM = 20;
export const DRIFT_EVENTS_PER_RUN = 200;

/** Docs one room may hold (issue #86). Each member removal revokes the removed member in every doc before it commits,
 *  so this bounds that fan-out, each call within DOC_REVOKE_TIMEOUT_MS. Over it, doc.create is rejected (doc_limit). */
export const MAX_DOCS_PER_ROOM = 50;
export const DOC_REVOKE_TIMEOUT_MS = 3_000;

/** Folders one room may hold (issue #86), the same as its docs. No folder is ever deleted yet, so the total is
 *  lifetime. Over it, folder.create is rejected (folder_limit). */
export const MAX_FOLDERS_PER_ROOM = 50;

/** Sliding log of the last `limit` allowed hits. A refused hit is not recorded. */
export class RateWindow {
  private readonly hits: number[] = [];
  constructor(private readonly limit: number, private readonly windowMs: number) {}

  hit(now: number): boolean {
    if (this.hits.length === this.limit) {
      if (now - this.hits[0]! < this.windowMs) return false;
      this.hits.shift();
    }
    this.hits.push(now);
    return true;
  }
}

/** Passkey step-up (issue #84). A person's first passkey needs an Access sign-in this recent, by the token's iat. */
export const BOOTSTRAP_FRESH_MS = 5 * 60_000;
/** Passkeys one person may hold. */
export const MAX_PASSKEYS = 10;
/** How long a registration ceremony's challenge lives. */
export const PASSKEY_CEREMONY_MS = 5 * 60_000;
/** How long a decision's step-up challenge lives. */
export const STEP_UP_MS = 2 * 60_000;
/** A recovery code's length in Crockford base32 characters: 128 random bits (issue #110). */
export const RECOVERY_CODE_CHARS = 26;
/** Recoveries one person may make in any RECOVERY_WINDOW_MS (issue #110). Each appends member.passkeys_reset to every
 *  room they are in, and each returns a fresh code, so without this a member could grow every shared log at will. */
export const RECOVERY_RATE = 3;
export const RECOVERY_WINDOW_MS = 3_600_000;
/** Rooms WorkspaceDO tells of passkey changes per alarm run (issue #110), well under a run's subrequest limit; the
 *  rest wait for the next run. A room that fails is retried after PASSKEY_NOTICE_RETRY_MS, PASSKEY_NOTICE_ATTEMPTS
 *  times in all. */
export const PASSKEY_NOTICE_BATCH = 100;
export const PASSKEY_NOTICE_RETRY_MS = 30_000;
export const PASSKEY_NOTICE_ATTEMPTS = 10;
/** The largest POST /passkeys body. */
export const MAX_PASSKEY_BODY_BYTES = 8 * 1024;

/** At most DOC_LOOKUP_RATE doc socket requests (connects and membership probes) per principal per room in any
 *  CONNECT_WINDOW_MS, counted by RoomDO.docLookup before the Worker addresses any DocDO (issue #86). */
export const DOC_LOOKUP_RATE = 30;
