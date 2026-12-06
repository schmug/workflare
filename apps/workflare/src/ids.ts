/** RFC 9562 UUIDv7: 48-bit ms timestamp, version 7, variant 10, random rest. Event ids only; never a cursor. */
export function uuidv7(now: number = Date.now()): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let ts = now;
  for (let i = 5; i >= 0; i--) { b[i] = ts % 256; ts = Math.floor(ts / 256); }
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Room ids (issue #16): a random UUIDv4 (122 random bits, no timestamp), minted only by WorkspaceDO.mintRoom.
 *  It is room_id in every event hash and the RoomDO's name, so it must never be client-chosen text. */
export const ROOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const mintRoomId = (): string => crypto.randomUUID();
