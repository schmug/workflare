const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
export const time = (ts: number) => clock.format(ts).replace(" ", "").toLowerCase();
/** Spend under a cent shows as <$0.01, so a real cost never reads as $0.00. */
export const usd = (micros: number) => (micros > 0 && micros < 10_000 ? "<$0.01" : `$${(micros / 1_000_000).toFixed(2)}`);
/** Long text cut at `max` characters; the thread holds the full reply. */
export const clip = (text: string, max = 280) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
export const minutes = (ms: number) => `${Math.max(0, Math.round(ms / 60_000))}m`;
const ACTIONS: Record<string, string> = { "mail.send": "send an email", "form.publish": "publish a form", "doc.edit": "edit a doc" };
export const actionText = (action: string) => ACTIONS[action] ?? action;
