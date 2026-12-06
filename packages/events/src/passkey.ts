// Passkey recovery (issue #110): a person who used their recovery code to replace every passkey they held.
// - member.passkeys_reset {member, method, removed}: actor and member are the person, subject is the member, appended to
//   every room they are in. method is "code" today ("delay" and "admin" are reserved for #111). removed counts the
//   passkeys the reset deleted. No credential ids, code or digest of one enters the body.
import { z } from "zod";
import { Actor } from "./schema.ts";

export const PASSKEY_RESET_METHODS = ["code"] as const;

export const PasskeysResetBody = z.strictObject({
  member: Actor,
  method: z.enum(PASSKEY_RESET_METHODS),
  removed: z.int().nonnegative(),
});
export type PasskeysResetBody = z.infer<typeof PasskeysResetBody>;
