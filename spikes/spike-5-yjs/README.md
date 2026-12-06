# Spike 5: Yjs sync on a hibernating DocDO (issue #82)

**Verdict: option (b), our own y-protocols sync in a DocDO, accepted by Schmug on 2026-10-02.** All five pass criteria pass. `src/doc.ts` is 408
lines, about 45 of which are test-only RPC, so criteria 1–3 took about 363 lines of server code. That is at the
issue's "more than about 400 lines" fallback rule, not clearly under it. The first passing version was 279 lines;
the rest is hardening that nineteen review rounds asked for (finding 4), which W5 needs whichever option it takes, so
the line count measures review depth more than the cost of option (b). Criterion 5 passed with no server change.
Nothing was deployed.

Run it with `./run.sh`, which runs `npm install --legacy-peer-deps`, then `npm test` (vitest-pool-workers, about
70 s because of the 60 s idle test), then `node pm-suggest.mjs`. npm 10 needs `--legacy-peer-deps` because its
peer-set resolver crashes (`edgesOut` of null) on this tree.

## What was built

- `src/doc.ts`, the DocDO. It owns one Y.Doc (Yjs 13.6.33) per Durable Object and speaks the y-protocols sync and
  awareness frames directly. It has no y-partyserver and no partyserver.
  - **Storage**: an update log plus a snapshot in DO SQLite. The snapshot is chunked at 1,000,000 bytes, under the
    2 MB row limit. The log folds into the snapshot at 500 rows or 1 MB, and again when the last socket closes. The
    Y.Doc is rebuilt from SQLite on the first frame after a wake.
  - **Awareness**: kept in SQLite, keyed by Yjs clientID, not in memory, so it survives hibernation. Each clientID
    belongs to the principal that first claims it, and a state is relayed only if it parses as a JSON object or null.
  - **Gate**: the same shape as RoomDO (`apps/workflare/src/room.ts:281`). It checks the `x-wf-principal` header,
    checks that `x-wf-room` matches the room the DO is named for, checks membership on connect and again on every
    frame, answers a plain GET with 426, and keeps a per-principal frame window that closes with 1013. Oversized or
    malformed frames close with 1003.
- `src/client.ts` is the Yjs client, generic over the Yjs build so the same code drives Yjs 13 and the Yjs 14 rc.
  `src/index.ts` has `AgentPeer`, a stand-in for AgentDO that holds an outbound socket from inside the Worker.
- `test/*.test.ts` covers criteria 1–5. `pm-suggest.mjs` is the editor-level check for criterion 5, run in Node
  with jsdom.

## Results against the pass criteria

| # | Criterion | Result |
|---|---|---|
| 1 | 3 browser-like peers + 1 in-Worker agent converge after `evictDurableObject`; reload matches | Pass. All five state vectors (4 peers + server) are equal after edits on both sides of an eviction. After everyone leaves, a cold instance reloads the snapshot (1 chunk) with the same state vector and text. |
| 2 | Newcomer after hibernation sees existing awareness within one round trip (partykit#420) | Pass. On connect the server sends its step 1 and then every live peer's awareness, read from SQLite. The newcomer holds all states before its step 2 arrives. |
| 3 | Closing 1 of 3 peers leaves the other 2 intact (partykit#421) | Pass. Only the closed client's state is removed, at both peers, on the server, and for a later newcomer. Further cases pass: a frame in which socket A tries to remove B's state is ignored; a clientID held by another principal is refused (409), and so is a connect without `?client=` (400); an awareness state that isn't JSON closes the sender (1003) and is never stored or relayed; a client that leaves and rejoins with the same clientID shows up again; and closing an old socket after the same client has reconnected keeps that client's state. |
| 4 | 3 idle sockets → 0 wakes over 60 s; snapshot size of a 1 MB-text doc | Pass. Over 60,009 ms there were 0 `webSocketMessage` calls, 0 frames at any peer, and no alarm. Snapshot sizes are below. |
| 5 | `@y/y` 14 rc + `@y/protocols` + `@y/prosemirror` suggestion mode round-trips accept/reject through an unchanged server | Pass, with one observation about rendering in the live view (see below). |

### Snapshot size, 1,000,000 characters of text

| Shape | Snapshot | Chunks | Cold load + measure (local) |
|---|---|---|---|
| One paste | 1,000,012 B | 2 | 14 ms |
| 10,000 inserts of 100 chars at random positions | 1,193,462 B | 2 | 63 ms |

## Findings that W5 has to carry

1. **Address one DocDO per doc, not per room.** I deviated from the issue's `getByName(room)` and named the DocDO
   `` `${room}:${doc}` ``. A room holds several docs, and suggestion mode binds two Y.Docs per doc (see 7), so one
   DO per room would have to multiplex several docs over y-protocols frames, which carry no doc name. The DocDO
   checks that the room prefix matches `x-wf-room`.
2. **0 wakes needs two client-side changes.** I inferred this from y-protocols' code, not by measuring a stock
   client. The y-protocols `Awareness` renews the local state every 15 s (`outdatedTimeout / 2`). y-websocket and
   YProvider send each renewal, so every idle peer would wake the DO four times a minute. Our client:
   - sends awareness only on `change`, never on `update`;
   - turns off the 30 s remote timeout with `clearInterval(awareness._checkInterval)`, because the server clears a
     peer's state when its socket closes.

   The server has no timers and no alarm, and answers `ping` with `setWebSocketAutoResponse`. y-protocols'
   `Awareness` sets an interval in its constructor, so the server never instantiates one; it keeps raw
   `(client, clock, state)` rows instead.
3. **A client must not send a goodbye on close.** `Awareness.destroy()` sets the local state to null with a higher
   clock. Our first client sent that frame, and it wiped the state of the same client's newer socket after a
   reconnect. The client now unsubscribes before it destroys the awareness.
4. **Review on PR #91 found ten more server rules, all now in place with tests.**
   - Tie each clientID to a principal, or a member can take a live peer's clientID and erase its presence.
   - Parse awareness states before relaying, or one bad state breaks every peer's `applyAwarenessUpdate`.
   - Re-check membership on every broadcast and on every connect, and close a removed member's socket and clear its
     state at once. Otherwise an idle removed member keeps reading edits, and a newcomer is sent its stale presence.
     RoomDO already re-checks on broadcast. On connect this runs before the clientID check, so a removed member's
     idle socket can't keep its clientID from a member.
   - Keep one open socket per clientID. On a reconnect the server closes the older socket (1000), so a late frame
     from it can't overwrite the new state. The connect snapshot leaves out the joining client's own row, which
     would otherwise replace its fresh local state, so `?client=` is required: the server must know the client
     before it sends that snapshot.
   - The server stamps every relayed awareness clock from one doc-wide counter it owns, ignoring the client's clock
     (a client could otherwise push it to 2^53, where it stops advancing). Peers remember a removed client's
     clock indefinitely (the timeout is off), so a client rejoining with the same id and a fresh `Awareness` was
     otherwise invisible to them. With a doc-wide counter the server keeps no row for a departed client: an
     earlier version kept per-client tombstones, which grew with every random clientID, and bounding them lost
     clocks that peers still remembered.
   - Bound awareness frames before decoding them: at most 64 KiB, nothing after the update, and 8 entries. A client
     only ever sends its own entry, and a frame declaring millions of entries would otherwise be decoded in full.
   - Cap open sockets at 8 per principal and 64 per doc (429 beyond either). The doc cap bounds a newcomer's awareness
     snapshot at 4 MiB, since membership alone has no size limit. The snapshot streams from the SQLite cursor.
   - Revoke removed members' sockets in one pass and tell the rest in one frame. Revoking one socket at a time
     re-entered `broadcast` per socket.
   - Send a newcomer the room's awareness in frames of about 1 MiB, not one frame. Each state may be up to 64 KiB,
     so a large enough room would otherwise push the snapshot past the 32 MiB message limit and lock newcomers out.
   - Refuse a sync frame with bytes after its message (1003), checked before it is applied, as for awareness.
   - Charge every upgrade to a per-principal connect window (10 a minute, as RoomDO), since each costs a snapshot
     and a reconnect of a held clientID passes the socket caps.
   - Charge every frame's bytes to a per-principal budget (64 MiB a minute, 1013 beyond it), text frames included
     (charged at 3 bytes a character, since they are refused only after they arrive). The frame count alone
     allowed 600 valid near-32 MiB updates a minute, each re-snapshotting the doc.
   - Keep all three rate windows (connects, frames, bytes) in SQLite, not memory, so a hibernation or eviction between
     bursts doesn't hand a principal a fresh budget. A refused attempt adds no row, and every charge prunes all principals' expired rows, so neither
     retries nor churned principals can grow the table.
     RoomDO keeps its windows in memory and has the same gap.
   - Answer one sync step 1 per socket and close on a second (1008). Each answer can be the whole doc, so the frame
     rate limit alone would let one member make the DO encode and send gigabytes a minute.
   - Write an update larger than a chunk straight into the chunked snapshot, not the update log. A full-state step 2
     can pass the 2 MB row limit. Local workerd doesn't enforce that limit, so the schema adds `CHECK`s at 1 MB.
5. **A close can wake the DO before `webSocketClose` runs.** When a close wakes a hibernated DocDO, the closing
   socket is already missing from `getWebSockets()` in the constructor (seen in local workerd). Without handling
   this, the constructor's stale-row sweep ate the state and `webSocketClose` had nothing left to clear and
   broadcast. The constructor now broadcasts the removals it sweeps.
6. **The frame cap must fit a full-state sync.** A peer seeding or recovering a doc sends the whole state vector
   difference as one sync step 2 frame, and splitting edits doesn't help there. A first cap of 1 MiB refused the
   1.19 MB scattered doc. The cap is now the platform's own
   [32 MiB](https://developers.cloudflare.com/changelog/post/2025-10-31-increased-websocket-message-size-limit/),
   and the snapshot tests seed each 1 MB doc from an offline peer in one frame, then sync it down to a fresh peer
   in one frame. A doc whose encoded state passes 32 MiB would need step 2 split into chunks, which W5 should plan
   for if docs can grow that large.
7. **Yjs 14 suggestion mode uses a second Y.Doc.** `@y/prosemirror` 2.0 binds the doc plus a suggestion doc, which
   holds the doc's content plus pending suggestions, through `Y.createDiffRenderer(doc, suggestionDoc)`. Each needs
   its own sync, so the test uses DocDOs `r5:spec` and `r5:spec-suggest`. The Yjs 13 server stores and relays
   Yjs 14 updates unchanged: state vectors match, and a late joiner rebuilds both docs from the server alone.
8. **Binary frames on a non-hibernation socket end arrive as `Blob`** under compat date 2026-09-20. This is
   confirmed: the test Worker's ends (no `binaryType`) saw only `Blob`, and `AgentPeer`, which sets
   `binaryType = "arraybuffer"` before `accept()`, saw only `ArrayBuffer`. A Blob has to be read asynchronously, so
   the client chains frames to keep them in order.

## Criterion 5 detail

- **Versions.** Newer than the issue named: `@y/y` 14.0.0-rc.28, `@y/protocols` 1.0.6-rc.1, `@y/prosemirror`
  2.0.0-14, all prerelease. The issue named rc.7, 1.0.6-0 and 2.0.0-0.
- **Over the wire** (`test/suggest.test.ts`, workerd). Two Yjs 14 editors each hold a doc and a suggestion doc,
  synced through the real DocDO. The test makes a suggested insert and delete, accepts both, then makes and rejects
  a second suggestion; a late joiner then sees the accepted text with nothing pending. The ProseMirror commands are
  thin wrappers over the DiffRenderer (`@y/prosemirror/src/commands.js`), so this test drives the DiffRenderer
  directly; ProseMirror's view needs a DOM, which workerd lacks.
- **In the editor** (`pm-suggest.mjs`, Node + jsdom). Two real `EditorView`s use `syncPlugin` +
  `configureYProsemirror({ ytype, renderer })`. Their Yjs 14 docs talk only through Yjs 13 docs that do what
  DocDO does with a frame: `applyUpdate`, then fan out the update the Yjs 13 doc re-encodes. A suggestion is typed
  in the view. `acceptChanges(from, to)` accepts the insert by range, then `rejectChanges` rejects the delete, and
  a late editor agrees.
- **Open observation.** The live `EditorView` showed the suggested text but no `y-attributed-*` marks, while the
  package's own `ynodeToPmnode` over the same docs and renderer did render both marks, and the commands worked. I
  didn't chase it. It is view-side, not server-side, and editor UI is out of scope here. W6 should start from the
  package's tiptap demo schema rather than `prosemirror-schema-basic`.
- **Packaging gotcha.** `@y/y`, `@y/protocols` and `@y/prosemirror` must share one `lib0` 1.0 rc. With `lib0` 0.2
  at the top level, npm nested three copies. The fix was to make 1.0 rc the top-level copy, with Yjs 13 nesting
  its own 0.2.

## Not covered

- A deployed run. Real hibernation timing and the platform's own wake counting were not observed. Locally, nothing
  hibernates on its own, so criterion 4 counts `webSocketMessage` calls, which is the only way a peer can wake the
  DO.
- Agent sign-in and the client's 1008/1013 backoff. RoomDO already has these, and W5 would reuse them. (The
  connect-rate window is here, copied from RoomDO, because review showed reconnects bypass the socket caps.) Only `apps/workflare/src/index.ts` may set `x-wf-principal` (`scripts/principal-setters.sh`).
- Choosing the production Yjs version. That goes through the second-opinion gate.
