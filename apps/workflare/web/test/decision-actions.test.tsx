// A doc edit is approved only in the doc (issue #88): the thread and run cards offer Review in the doc and Deny,
// except at tier 2, whose typed phrase and passkey only the card asks for.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Decision } from "@workflare/views";
import { DecisionActions, editedDoc } from "../src/components/Decision.tsx";

const DOC = "0a0a0a0a-0000-4000-8000-00000000000a";
const d = (extra: Partial<Decision> = {}): Decision => ({
  id: "d1", run: "r1", agent: "agent:lark", agentName: "lark", sponsor: "user:a", sponsorName: "a",
  action: "plan.proceed", blastRadius: 1, reversible: true, tier: 0, payloadDigest: "a".repeat(64), grantRev: 1,
  requestedAt: 0, payload: null, state: "pending", resolved: null, ...extra,
});
const render = (x: Decision) => renderToStaticMarkup(<DecisionActions decision={x} viewer="user:a" onResolve={async () => "added"} onOpenDoc={() => {}} />);

describe("decision actions for a doc edit (issue #88)", () => {
  it("names the doc a doc.edit would change, and nothing for other actions", () => {
    expect(editedDoc(d({ action: "doc.edit", payload: { doc: DOC, update: "b".repeat(64) } }))).toBe(DOC);
    expect(editedDoc(d())).toBeNull();
  });

  it("offers Review in the doc and Deny for a doc edit, never Approve", () => {
    const html = render(d({ action: "doc.edit", payload: { doc: DOC, update: "b".repeat(64) } }));
    expect(html).toContain("Review in the doc");
    expect(html).toContain("Deny");
    expect(html).not.toContain("Approve");
  });

  it("keeps the typed phrase and passkey on the card for a tier 2 doc edit, which the doc can't approve", () => {
    const html = render(d({ action: "doc.edit", tier: 2, reversible: false, payload: { doc: DOC, update: "b".repeat(64) } }));
    expect(html).toContain("Approve with passkey");
    expect(html).toContain("Type <code>doc.edit</code> to approve");
    expect(html).not.toContain("Review in the doc");
  });

  it("keeps Approve for any other tier 0 decision", () => {
    const html = render(d());
    expect(html).toContain("Approve");
    expect(html).not.toContain("Review in the doc");
  });
});
