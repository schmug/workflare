import { describe, expect, it } from "vitest";
import type { Decision } from "@workflare/views";
import { blocked, needsPasskey, riskText } from "../src/components/Decision.tsx";

const d = (extra: Partial<Decision> = {}): Decision => ({
  id: "d1", run: "r1", agent: "agent:kestrel", agentName: "Kestrel", sponsor: "user:a", sponsorName: "a",
  action: "form.publish", blastRadius: 1, reversible: true, tier: 0, payloadDigest: "a".repeat(64), grantRev: 1,
  requestedAt: 0, payload: null, state: "pending", resolved: null, ...extra,
});

describe("decision buttons (issue #85)", () => {
  it("lets the sponsor approve or deny a tier-0 decision", () => {
    expect(blocked(d(), true)).toEqual({ approve: null, deny: null });
  });

  it("asks for a passkey on tier 1+, and holds tier 2's approval until its action is typed, never its denial (issue #84)", () => {
    expect([needsPasskey(d()), needsPasskey(d({ tier: 1 })), needsPasskey(d({ tier: null }))]).toEqual([false, true, true]);
    expect(blocked(d({ tier: 1, reversible: false }), true)).toEqual({ approve: null, deny: null });
    const t2 = d({ tier: 2, reversible: false, blastRadius: 40, action: "mail.send" });
    expect(blocked(t2, true).approve).toBe("Type mail.send to approve");
    expect(blocked(t2, true, "mail.sen").approve).toBe("Type mail.send to approve");
    expect(blocked(t2, true, "mail.send")).toEqual({ approve: null, deny: null });
    expect(blocked(t2, true).deny).toBeNull();
  });

  it("disables both in demo mode, and when the log holds no grant revision to send", () => {
    expect(blocked(d(), false)).toEqual({ approve: "Read-only in demo mode", deny: "Read-only in demo mode" });
    expect(blocked(d({ grantRev: null }), true).deny).toMatch(/grant revision/);
  });

  it("says the risk in a few words", () => {
    expect(riskText(d({ tier: 2, reversible: false, blastRadius: 40 }))).toBe("40 affected · can't be undone · tier 2");
  });
});
