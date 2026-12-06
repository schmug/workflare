import { useState } from "react";
import type { PasskeyState } from "../api.ts";

/** What the rail's passkey section can do, wired to the Worker by the shell (issues #84, #110). Each action rejects with
 *  the Worker's reason, "cancelled" or "passkey_failed". */
export interface PasskeyActions {
  /** Adds a passkey on this device; resolves with the recovery code when it was the viewer's first. */
  add: () => Promise<string | null>;
  remove: (id: string) => Promise<void>;
  /** Replaces the recovery code; resolves with the new one. */
  newCode: () => Promise<string>;
  /** Replaces every passkey with one on this device using a recovery code; resolves with the new code. */
  recover: (code: string) => Promise<string>;
}

/** What a passkey refusal reads as; any other shows as the server's code. */
export const PASSKEY_REFUSED: Record<string, string> = {
  reauth_required: "This needs a fresh sign-in. Sign out, sign back in, then try again within 5 minutes.",
  recovery_required: "You've had passkeys here before, so you need your recovery code to start over.",
  assertion_required: "Confirm with a passkey you already have first.",
  passkey_limit: "You have the most passkeys allowed.",
  cancelled: "Cancelled.",
  passkey_failed: "This browser couldn't use a passkey.",
  no_ceremony: "That took too long. Try again.",
  known_passkey: "That passkey is already added.",
  invalid: "The passkey check didn't pass. Try again.",
  last_passkey: "That's your only passkey. Add another one before removing it.",
  same_passkey: "Confirm with a different passkey than the one you're removing.",
  unknown_passkey: "That passkey is already gone.",
  no_passkey: "You have no passkey to confirm with.",
  wrong_code: "That recovery code doesn't match. Check it and try again.",
  recovery_limit: "You've recovered too many times in the last hour. Try again later.",
};
const refused = (e: unknown) => {
  const r = e instanceof Error ? e.message : "passkey_failed";
  return PASSKEY_REFUSED[r] ?? `Not done: ${r}`;
};

const added = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** The viewer's passkeys and recovery code. A passkey is what approves a tier 1+ decision (issue #84); the recovery code
 *  replaces them all when every one is lost (issue #110). `state` is null while loading. */
export function Passkeys({ state, actions, reload }: { state: PasskeyState | null; actions: PasskeyActions; reload: () => void }) {
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
  const count = state?.passkeys.length ?? null;

  /** Runs one action, showing its outcome; a code it resolves with opens the save-your-code panel, replacing any code
   *  on screen. A code stays up until it is dismissed or replaced, and no new one can be asked for while it is up. */
  const run = (act: () => Promise<string | null | void>, done: string) => {
    setBusy(true);
    setNote(null);
    void act().then((c) => {
      if (typeof c === "string") setCode(c);
      setNote(done);
      setRecovering(false);
    }, (e: unknown) => {
      setNote(refused(e));
      if (e instanceof Error && e.message === "recovery_required") setRecovering(true);
    }).finally(() => { setBusy(false); reload(); });
  };

  return (
    <>
      <h2 className="rail-heading">Passkeys</h2>
      <div className="rail-passkeys">
        <p>{count === null ? "…" : count === 0 ? "None yet. Approving a risky decision needs one." : `${count} added.`}</p>
        {count === 1 && <p className="passkey-nudge">Add a second one on another device or a security key, so losing this one doesn't lock you out.</p>}
        {count !== null && count > 0 && (
          <ul className="passkey-list">
            {state!.passkeys.map((p) => (
              <li key={p.id}>
                <span>Added {added(p.created_at)}</span>
                {count > 1 && <button type="button" className="link-btn" disabled={busy}
                  onClick={() => run(() => actions.remove(p.id), "Removed.")}>Remove</button>}
              </li>
            ))}
          </ul>
        )}
        <button type="button" className="btn" disabled={busy} onClick={() => run(actions.add, "Added.")}>{busy ? "Working…" : "Add a passkey"}</button>
        {count !== null && count > 0 && (
          <p>
            {state!.recovery_code ? "Recovery code saved. " : "No recovery code yet. "}
            <button type="button" className="link-btn" disabled={busy || code !== null} onClick={() => run(actions.newCode, "New recovery code made.")}>
              {state!.recovery_code ? "Make a new one" : "Make one"}
            </button>
          </p>
        )}
        {code !== null && <RecoveryCode code={code} onDone={() => setCode(null)} />}
        {note && <p className="rail-note" role="status">{note}{note === PASSKEY_REFUSED["reauth_required"] && <> <a href="/cdn-cgi/access/logout">Sign out</a></>}</p>}
        {recovering
          ? <Recover busy={busy} onRecover={(typed) => run(() => actions.recover(typed), "Recovered. Your old passkeys were removed.")} onCancel={() => setRecovering(false)} />
          : <button type="button" className="link-btn" onClick={() => setRecovering(true)}>Lost your passkeys?</button>}
      </div>
    </>
  );
}

/** A just-issued recovery code: shown once, never again. */
function RecoveryCode({ code, onDone }: { code: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="recovery-code" role="region" aria-label="Your recovery code">
      <p>Save this recovery code in your password manager. It's shown only this once, and it replaces any earlier code.</p>
      <code>{code}</code>
      <div className="recovery-code-actions">
        <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(code).then(() => setCopied(true), () => setCopied(false))}>
          {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" className="btn" onClick={onDone}>I've saved it</button>
      </div>
    </div>
  );
}

/** Recovering with the code: it replaces every passkey the viewer holds with a new one on this device. */
function Recover({ busy, onRecover, onCancel }: { busy: boolean; onRecover: (code: string) => void; onCancel: () => void }) {
  const [typed, setTyped] = useState("");
  return (
    <form className="rail-form recover-form" onSubmit={(ev) => { ev.preventDefault(); if (typed.trim()) onRecover(typed.trim()); }}>
      <p>Your recovery code replaces all your passkeys with a new one on this device. It needs a sign-in from the last 5 minutes.</p>
      <label className="visually-hidden" htmlFor="recovery-code">Recovery code</label>
      <input id="recovery-code" value={typed} onChange={(ev) => setTyped(ev.target.value)} placeholder="Recovery code"
        autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={40} />
      <button type="submit" className="btn" disabled={busy || !typed.trim()}>Recover</button>
      <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>
    </form>
  );
}
