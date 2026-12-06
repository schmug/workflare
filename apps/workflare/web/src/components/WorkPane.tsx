// The work pane (issue #86, after the owner's review): two tabs in its header, Docs (the room's doc browser, or the open
// doc) and Agents (the selected run). ARIA tabs with automatic activation: arrows, Home and End move and select.
import { useRef, type ReactNode } from "react";

export type WorkTab = "docs" | "agents";
export const WORK_TABS: readonly { id: WorkTab; label: string }[] = [{ id: "docs", label: "Docs" }, { id: "agents", label: "Agents" }];

/** The tab index `key` moves to from tab `i` of `n` (wrapping), or null for a key the tablist doesn't handle. */
export function tabKey(key: string, i: number, n: number): number | null {
  switch (key) {
    case "ArrowRight": return (i + 1) % n;
    case "ArrowLeft": return (i - 1 + n) % n;
    case "Home": return 0;
    case "End": return n - 1;
    default: return null;
  }
}

export function WorkPane(props: { tab: WorkTab; onTab: (tab: WorkTab) => void; docs: ReactNode; agents: ReactNode }) {
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <section className="work" aria-label="Work">
      <div className="work-tabs" role="tablist" aria-label="Work">
        {WORK_TABS.map((t, i) => (
          <button key={t.id} ref={(el) => { tabs.current[i] = el; }} type="button" role="tab" id={`work-tab-${t.id}`} className="work-tab"
            aria-selected={props.tab === t.id} aria-controls={`work-panel-${t.id}`} tabIndex={props.tab === t.id ? 0 : -1}
            onClick={() => props.onTab(t.id)}
            onKeyDown={(ev) => {
              const j = tabKey(ev.key, i, WORK_TABS.length);
              if (j === null) return;
              ev.preventDefault();
              props.onTab(WORK_TABS[j]!.id);
              tabs.current[j]?.focus();
            }}>{t.label}</button>
        ))}
      </div>
      {/* Only the selected panel renders its content, so a doc's socket closes when Agents is picked. */}
      {WORK_TABS.map((t) => (
        <div key={t.id} role="tabpanel" id={`work-panel-${t.id}`} aria-labelledby={`work-tab-${t.id}`} className="work-panel"
          hidden={props.tab !== t.id} tabIndex={0}>
          {props.tab === t.id ? (t.id === "docs" ? props.docs : props.agents) : null}
        </div>
      ))}
    </section>
  );
}
