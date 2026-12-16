// Only a token received directly from ElevenLabs can associate a provider room with an app session.
const globalState = globalThis as typeof globalThis & { sejongVoiceRooms?: Map<string, { sessionId: string; expires: number }> };
const rooms = globalState.sejongVoiceRooms ??= new Map();
export const roomPattern = /^conv_[a-zA-Z0-9]{5,96}$/;

export function voiceRoomFromToken(token: string): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof claims.video?.room === "string" ? claims.video.room.match(/(?:^|_)(conv_[a-zA-Z0-9]{5,96})$/)?.[1] : undefined;
  } catch { return undefined; }
}

export function registerVoiceRoom(token: string, sessionId: string, now = Date.now()) {
  try {
    const room = voiceRoomFromToken(token);
    if (!room) return;
    for (const [key, value] of rooms) if (value.expires <= now) rooms.delete(key);
    if (!rooms.has(room) && rooms.size >= 1000) return;
    rooms.set(room, { sessionId, expires: now + 15 * 60_000 });
  } catch { /* Measurement is optional; the voice session can still start. */ }
}
export function ownsVoiceRoom(room: string, sessionId: string, now = Date.now()) {
  const grant = rooms.get(room);
  return Boolean(grant && grant.expires > now && grant.sessionId === sessionId);
}
