import "server-only";
import { timingSafeEqual } from "node:crypto";
import { roomPattern } from "./timing-access.ts";
import { runVoiceContextTurn } from "./conversation-bridge.ts";
import { isSessionError } from "../sessions/store.ts";

export async function readBoundedJson(request: Request, limit = 100_000) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") throw new Error("INVALID_INPUT");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("INVALID_INPUT");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) { void reader.cancel(); throw new Error("INVALID_INPUT"); }
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new Error("INVALID_INPUT"); }
  } finally { reader.releaseLock(); }
}

export async function handleVoiceBridge(request: Request) {
  const reply = (status: number, data: unknown) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  const secret = process.env.TEAM_VOICE_BRIDGE_SECRET;
  if (!secret || secret.length < 32) return reply(503, { code: "UNAVAILABLE" });
  const supplied = request.headers.get("authorization") ?? "";
  const expected = "Bearer " + secret;
  if (Buffer.byteLength(supplied) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return reply(403, { code: "FORBIDDEN" });
  try {
    const body = await readBoundedJson(request, 20_000);
    if (!body || Object.keys(body).sort().join(",") !== "event,room,text" || !roomPattern.test(body.room) ||
      !Number.isSafeInteger(body.event) || body.event < 0 || typeof body.text !== "string" || !body.text.trim() || body.text.length > 4000) return reply(400, { code: "INVALID_INPUT" });
    return reply(200, await runVoiceContextTurn(body.room, body.event, body.text.trim(), request.signal));
  } catch (error) {
    return reply(isSessionError(error) ? error.httpStatus : error instanceof Error && error.message === "INVALID_INPUT" ? 400 : 503,
      { code: isSessionError(error) ? error.code : "UNAVAILABLE" });
  }
}
