#!/usr/bin/env bash
# Fails when a file under apps/*/src, other than those in `allowlist`, names a principal to RoomDO (issue #47,
# option A). RoomDO trusts x-wf-principal on fetch, and its create/summary/addAgent/admitAgent/grant/revokeGrant/docLookup/passkeysChanged RPCs take the
# actor as an argument, so any file that does either can act as any person. FixtureDO's start/stop take the sponsor
# the same way and pass it to addAgent/grant (issue #36). Adding a file here is the reviewed diff.
# Flags, outside comment-only lines:
# - a quoted x-wf-principal literal (any case) not read by .get/.has/.delete, i.e. setting the header;
# - a .create( .summary( .addAgent( .admitAgent( .grant( .revokeGrant( .docLookup( .passkeysChanged( .start( .stop( call on anything but `this`, in a file whose
#   code names the ROOM or FIXTURE binding or the RoomDO or FixtureDO class, i.e. calling the RPCs through a stub.
# DocDO (issue #86) trusts x-wf-principal on fetch the same way, so a second pass covers it with its own allowlists:
# - a file whose code names the DOC binding or the DocDO class may set x-wf-principal only if it is in `doc_setters`
#   (index.ts alone: fixture.ts's RoomDO allowance does not extend to docs);
# - DocDO's membership and proposal RPCs (.init( .revokeMembers( .release( .bindProposal( .applyProposal() on anything but
#   `this` only in `doc_rpc_callers` (room.ts), in a file naming DOC or DocDO; they take no principal to act as, but they
#   decide who may hold a doc socket, and which agent edit lands in a doc and when (issue #87);
# - RoomDO's doc RPCs (.docAccess( .docSnapshotted() on anything but `this` only in `room_doc_callers` (doc.ts), in a
#   file naming ROOM or RoomDO, so nothing else can make a room append doc.snapshotted.
# - DocDO's .readText( on anything but `this` only in `doc_readers` (agent.ts), in a file naming DOC or DocDO: it hands
#   a doc's text to whoever asks, so only Lark, which reads the doc its sponsor's message named, may (issue #88).
# A textual guard against accidents, not a determined author: a stub passed through untyped code or a computed method
# name gets past it. Scans tracked and untracked, non-ignored files. POSIX classes only: runs on BSD and GNU tools.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
# fixture.ts: FixtureDO passes the Worker-derived sponsor to addAgent/grant (issue #36; dev and preview only).
# workspace.ts: WorkspaceDO's alarm passes the person whose passkeys it just changed to passkeysChanged (issue #110).
allowlist=(apps/workflare/src/index.ts apps/workflare/src/fixture.ts apps/workflare/src/workspace.ts)
doc_setters=(apps/workflare/src/index.ts)
doc_rpc_callers=(apps/workflare/src/room.ts)
room_doc_callers=(apps/workflare/src/doc.ts)
doc_readers=(apps/workflare/src/agent.ts)

specs=(':(glob)apps/*/src/**')
for f in "${allowlist[@]}"; do specs+=(":(exclude)$f"); done
files=()
while IFS= read -r f; do [ -f "$f" ] && files+=("$f"); done < <(git ls-files -co --exclude-standard -- "${specs[@]}")
found=""
if [ "${#files[@]}" -gt 0 ]; then
found=$(awk '
  function flush(  i) { if (holder) for (i = 1; i <= n; i++) print calls[i]; holder = 0; n = 0 }
  FNR == 1 { flush() }
  /^[[:space:]]*(\/\/|\/\*|\*)/ { next }
  {
    if ($0 ~ /(^|[^[:alnum:]_$])(ROOM|RoomDO|FIXTURE|FixtureDO)([^[:alnum:]_$]|$)/) holder = 1
    low = tolower($0)
    if (low ~ /["'\''`]x-wf-principal["'\''`]/ && low !~ /\.(get|has|delete)\([[:space:]]*["'\''`]x-wf-principal/)
      print FILENAME ":" FNR ": sets x-wf-principal: " $0
    s = $0
    gsub(/this[?]?\.(create|summary|addAgent|admitAgent|grant|revokeGrant|docLookup|passkeysChanged|start|stop)/, "", s)
    if (s ~ /\.(create|summary|addAgent|admitAgent|grant|revokeGrant|docLookup|passkeysChanged|start|stop)[[:space:]]*(<[^>]*>)?[[:space:]]*\(/)
      calls[++n] = FILENAME ":" FNR ": calls a RoomDO or FixtureDO RPC on a stub: " $0
  }
  END { flush() }
' "${files[@]}")
fi
all=()
while IFS= read -r f; do [ -f "$f" ] && all+=("$f"); done < <(git ls-files -co --exclude-standard -- ':(glob)apps/*/src/**')
docs_found=""
if [ "${#all[@]}" -gt 0 ]; then
  docs_found=$(awk -v setters=" ${doc_setters[*]} " -v rpc=" ${doc_rpc_callers[*]} " -v roomrpc=" ${room_doc_callers[*]} " -v readers=" ${doc_readers[*]} " '
    function flush(  i) { if (docholder) for (i = 1; i <= n; i++) print hits[i]; if (roomholder) for (i = 1; i <= m; i++) print rhits[i]; docholder = 0; roomholder = 0; n = 0; m = 0 }
    FNR == 1 { flush() }
    /^[[:space:]]*(\/\/|\/\*|\*)/ { next }
    {
      if ($0 ~ /(^|[^[:alnum:]_$])(DOC|DocDO)([^[:alnum:]_$]|$)/) docholder = 1
      if ($0 ~ /(^|[^[:alnum:]_$])(ROOM|RoomDO)([^[:alnum:]_$]|$)/) roomholder = 1
      low = tolower($0)
      if (index(setters, " " FILENAME " ") == 0 && low ~ /["'\''`]x-wf-principal["'\''`]/ && low !~ /\.(get|has|delete)\([[:space:]]*["'\''`]x-wf-principal/)
        hits[++n] = FILENAME ":" FNR ": sets x-wf-principal in a file holding DocDO stubs: " $0
      s = $0
      gsub(/this[?]?\.(init|revokeMembers|release|bindProposal|applyProposal|docAccess|docSnapshotted|readText)/, "", s)
      if (index(rpc, " " FILENAME " ") == 0 && s ~ /\.(init|revokeMembers|release|bindProposal|applyProposal)[[:space:]]*(<[^>]*>)?[[:space:]]*\(/)
        hits[++n] = FILENAME ":" FNR ": calls a DocDO membership or proposal RPC on a stub: " $0
      if (index(readers, " " FILENAME " ") == 0 && s ~ /\.readText[[:space:]]*(<[^>]*>)?[[:space:]]*\(/)
        hits[++n] = FILENAME ":" FNR ": reads a doc through a DocDO stub: " $0
      if (index(roomrpc, " " FILENAME " ") == 0 && s ~ /\.(docAccess|docSnapshotted)[[:space:]]*(<[^>]*>)?[[:space:]]*\(/)
        rhits[++m] = FILENAME ":" FNR ": calls a RoomDO doc RPC on a stub: " $0
    }
    END { flush() }
  ' "${all[@]}")
fi
status=0
if [ -n "$found" ]; then
  printf '%s\n' "$found"
  echo "principal-setters: only allowlisted files may name a principal to RoomDO or FixtureDO (lines above)." >&2
  echo "principal-setters: allowlist is in scripts/principal-setters.sh: ${allowlist[*]}" >&2
  status=1
fi
if [ -n "$docs_found" ]; then
  printf '%s\n' "$docs_found"
  echo "principal-setters: DocDO's principal header and membership and proposal RPCs are limited to ${doc_setters[*]} and ${doc_rpc_callers[*]}, its readText to ${doc_readers[*]}, RoomDO's doc RPCs to ${room_doc_callers[*]} (lines above)." >&2
  status=1
fi
if [ "$status" -ne 0 ]; then exit 1; fi
echo "principal-setters: clean"
