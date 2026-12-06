import type { Decision, LogEvent, Roster } from "@workflare/views";

/** A log event as the UI holds it: the views fields (with any text that rode along) plus its seq. */
export type UiEvent = LogEvent & { seq: number; command_id?: string | null; title?: string; name?: string };

export interface RoomView {
  org: string;
  room: string;
  /** Display name for the room, when the viewer's room list has one. */
  title?: string;
  viewer: string;
  roster: Roster;
  log: UiEvent[];
  now: number;
  status: "demo" | "connecting" | "live" | "backoff" | "closed" | "not_member";
  /** Sends message.post, naming `doc`, the doc open in the work pane, if any (issue #88); resolves with "added" or the
   *  reason it was refused, by the room or before sending. */
  send?: (text: string, doc?: string) => Promise<string>;
  /** Sends a member's run.stop for `run` (issue #50); resolves with "added" or the room's rejection reason. */
  stop?: (run: string) => Promise<string>;
  /** Sends the sponsor's decision.resolve for `decision` (issue #85) with the digest and grant revision the log
   *  holds; resolves with "added" or the room's rejection reason. Approving tier 1+ runs passkey step-up first, with
   *  `phrase` typed for tier 2 (issue #84). */
  resolve?: (decision: Decision, outcome: "approved" | "denied", phrase?: string) => Promise<string>;
  /** Sends member.add; resolves with "added" or the room's rejection reason. */
  addMember?: (member: string) => Promise<string>;
  /** Renews the real agent's grant with the viewer as sponsor (issue #93); rejects with the Worker's reason. */
  renewAgent?: () => Promise<void>;
  /** Sends doc.create {title, folder?} (issue #86); resolves with "added" and the new doc's id, or the room's rejection
   *  reason. `folder` null or absent creates it at the room's top level. */
  createDoc?: (title: string, folder?: string | null) => Promise<{ outcome: string; doc?: string }>;
  /** Sends folder.create {name}; resolves with "added" and the new folder's id, or the room's rejection reason. */
  createFolder?: (name: string) => Promise<{ outcome: string; folder?: string }>;
  /** Sends folder.rename {folder, name}; resolves with "added" or the room's rejection reason. */
  renameFolder?: (folder: string, name: string) => Promise<string>;
  /** Sends doc.move {doc, folder}; null moves it to the top level. Resolves with "added" or the rejection reason. */
  moveDoc?: (doc: string, folder: string | null) => Promise<string>;
  /** From not_member: reopens the room once. */
  retry?: () => void;
  /** Echo latency of the viewer's own messages; set only under ?debug=1 (issue #59). */
  latency?: { p50: number | null; p95: number | null; n: number };
}
