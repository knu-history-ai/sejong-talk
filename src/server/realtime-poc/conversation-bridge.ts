import "server-only";
import type { ConversationContext } from "../../lib/conversation-context.ts";
import { selectSessionContext } from "../ai/conversation-context.ts";
import { generateBedrockVoiceAnswer, type VoiceAnswerResult } from "../ai/bedrock-answer.ts";
import { requestBedrockCandidate } from "../ai/bedrock-request.ts";
import { SessionError, type SessionHandle } from "../sessions/store.ts";
import { voiceRoomFromToken } from "./timing-access.ts";

type Room = { session: SessionHandle; context: ConversationContext; controller: AbortController;
  expires: number; busy: boolean; turns: Map<number, { text: string; result: Promise<VoiceAnswerResult> }> };
const state = globalThis as typeof globalThis & { sejongVoiceContexts?: Map<string, Room> };
const rooms = state.sejongVoiceContexts ??= new Map<string, Room>();
const unavailable = () => new SessionError("SESSION_EXPIRED", 401, "음성 대화를 다시 시작해 주세요.");
function remove(room: string) { rooms.get(room)?.controller.abort(); rooms.delete(room); }

export function registerVoiceContext(token: string, session: SessionHandle, context: ConversationContext) {
  const room = voiceRoomFromToken(token);
  if (!room) throw unavailable();
  const id = session.assertActive().sessionId;
  for (const [key, entry] of rooms) {
    if (entry.expires <= Date.now() || entry.session.signal.aborted || entry.session === session ||
      (() => { try { return entry.session.assertActive().sessionId === id; } catch { return true; } })()) remove(key);
  }
  if (rooms.size >= 1000) throw new SessionError("LIMIT_EXCEEDED", 429, "잠시 뒤 다시 시작해 주세요.");
  // Resolve once against the authenticated session, not the provider's transcript.
  const retained = selectSessionContext(session, context);
  const entry: Room = { session, context: { contextAnswerIds: retained.map(turn => turn.answer.answerId) },
    controller: new AbortController(), expires: Date.now() + 15 * 60_000, busy: false, turns: new Map() };
  rooms.set(room, entry);
  session.signal.addEventListener("abort", () => { if (rooms.get(room) === entry) remove(room); }, { once: true });
  return room;
}

export function revokeVoiceContext(room: string, session: SessionHandle) {
  const entry = rooms.get(room);
  if (entry && entry.session.assertActive().sessionId === session.assertActive().sessionId) remove(room);
}

export async function runVoiceContextTurn(room: string, event: number, text: string, signal: AbortSignal,
  generate: typeof generateBedrockVoiceAnswer = input => generateBedrockVoiceAnswer(input, {
    candidate: (prompt, options) => requestBedrockCandidate(prompt, { ...options,
      log: metric => console.info(JSON.stringify({ ...metric, conversationId: room })) }),
  })): Promise<VoiceAnswerResult> {
  const entry = rooms.get(room);
  if (!entry || entry.expires <= Date.now() || entry.controller.signal.aborted) { remove(room); throw unavailable(); }
  entry.session.assertActive();
  const replay = entry.turns.get(event);
  if (replay) {
    if (replay.text !== text) throw new SessionError("REQUEST_CONFLICT", 409, "같은 질문 번호를 다시 사용할 수 없습니다.");
    return replay.result;
  }
  if (entry.busy || entry.turns.size >= 100) throw new SessionError("LIMIT_EXCEEDED", 429, "진행 중인 답변이 끝난 뒤 다시 시작해 주세요.");
  entry.busy = true;
  const result = (async (): Promise<VoiceAnswerResult> => {
    const combined = AbortSignal.any([signal, entry.controller.signal, entry.session.signal, AbortSignal.timeout(25_000)]);
    try {
      const recentConversation = selectSessionContext(entry.session, entry.context);
      const result = await generate({ transcript: [{ role: "user", content: text }], recentConversation, signal: combined });
      entry.session.assertActive();
      if (combined.aborted || rooms.get(room) !== entry) return { ...result, serverStatus: "cancelled", answer: null, blockReason: "CANCELLED" };
      if (result.serverStatus === "approved" && result.answer) {
        // Server-only ID identifies a voice answer even though the archive uses synthetic IDs.
        result.answer.answerId = result.requestId;
        entry.session.appendApprovedTurn({ userText: text, answer: result.answer });
        entry.context.contextAnswerIds = [...entry.context.contextAnswerIds, result.answer.answerId].slice(-30);
      }
      return result;
    } finally { entry.busy = false; }
  })();
  entry.turns.set(event, { text, result });
  return result;
}
