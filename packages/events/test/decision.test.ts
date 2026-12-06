import { describe, expect, it } from "vitest";
import { DecisionResolveBody, decisionDigest, jcs, riskTier, sha256Hex } from "../src/index.ts";

describe("decisions (issue #83)", () => {
  it("binds the digest to the room, action, subject and payload, independent of key order", async () => {
    const d = { room: "r1", action: "form.publish", subject: "run:x", payload: { form: "form:intake", version: 1 } };
    expect(await decisionDigest(d)).toBe(await sha256Hex(jcs(d)));
    expect(await decisionDigest({ ...d, payload: { version: 1, form: "form:intake" } })).toBe(await decisionDigest(d));
    for (const other of [{ room: "r2" }, { action: "form.delete" }, { subject: "run:y" }, { payload: { form: "form:other", version: 1 } }]) {
      expect(await decisionDigest({ ...d, ...other })).not.toBe(await decisionDigest(d));
    }
  });

  it("tiers 0 only reversible asks touching at most one thing, and 2 irreversible ones touching more", () => {
    const t = (blast_radius: number, reversible: boolean) => riskTier({ action: "a.b", blast_radius, reversible });
    expect([t(0, true), t(1, true), t(2, true), t(1, false), t(2, false), t(40, false)]).toEqual([0, 0, 1, 1, 2, 2]);
  });

  it("lets a person answer only approved or denied, naming the digest and grant revision", () => {
    const body = { decision: "d1", outcome: "approved", payload_digest: "a".repeat(64), grant_rev: 1 };
    expect(DecisionResolveBody.safeParse(body).success).toBe(true);
    for (const bad of [{ outcome: "expired" }, { outcome: "withdrawn" }, { grant_rev: 0 }, { payload_digest: "A".repeat(64) }, { decision: "d 1" }, { step_up: true }]) {
      expect(DecisionResolveBody.safeParse({ ...body, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
