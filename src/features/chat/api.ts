import { appPath, appStorageKey } from "../../lib/app-scope";
import { MAX_TURN_REQUESTS_PER_SESSION } from "../../lib/chat-limits";
import type { ConversationContext } from "../../lib/conversation-context";
import { browserUuid } from "../../lib/browser-uuid";
import type { Conversation } from "./chat-history";
import { turnSurvives } from "./chat-history-v2";
import { sessionHeaders, type SessionBinding } from "./session-v2";
import type { CreateSessionResponse, SessionId, SessionStartAttempt, TurnRequest, TurnResponse } from "@/contracts";

export class ChatTransportError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "네트워크 연결을 확인해 주세요.", { cause });
  }
}

export function newChatStartAttempt(): SessionStartAttempt {
  return { id: browserUuid(), proof: browserUuid() };
}

const pendingStartKey = appStorageKey("sejong-pending-chat-start");
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function restorePendingChatStart(): SessionStartAttempt | null {
  const attempt = window.history.state?.[pendingStartKey];
  if (typeof attempt?.id === "string" && typeof attempt.proof === "string" &&
      uuidV4.test(attempt.id) && uuidV4.test(attempt.proof) && attempt.id !== attempt.proof) {
    return { id: attempt.id, proof: attempt.proof };
  }
  return null;
}

export function storePendingChatStart(attempt: SessionStartAttempt | null): void {
  try {
    // Reload keeps this history entry, while a newly opened page or a different entry has its own state.
    const state = { ...window.history.state };
    if (attempt) state[pendingStartKey] = attempt;
    else delete state[pendingStartKey];
    window.history.replaceState(state, "");
  } catch {
    // A browser that disallows history state changes can still retry from memory.
  }
}

async function send(url: string, method: string, { body, signal, headers }: {
  body?: unknown; signal?: AbortSignal; headers?: Record<string, string>;
} = {}) {
  const response = await fetch(appPath(url), { method, credentials: "same-origin", cache: "no-store", signal,
    headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(error => { throw new ChatTransportError(error); });
  const result = await response.json().catch(error => { throw new ChatTransportError(error); });
  if (!result || typeof result.status !== "string" || (!response.ok && result.status !== "failed")) {
    throw new ChatTransportError(new Error("서버 응답을 확인하지 못했어요. 다시 시도해 주세요."));
  }
  return result;
}

export async function createChatSession({ id, proof }: SessionStartAttempt): Promise<CreateSessionResponse> {
  const result = await send("/api/sessions", "POST", {
    body: { characterId: "sejong" },
    headers: { "x-sejong-start-id": id, "x-sejong-start-proof": proof },
  });
  if (result.status === "failed" && typeof result.code === "string" && typeof result.message === "string") {
    throw new Error(result.message);
  }
  if (result.status !== "created" || typeof result.sessionId !== "string" || typeof result.intro !== "string" ||
      !Array.isArray(result.suggestedQuestions) || !result.suggestedQuestions.every((question: unknown) => typeof question === "string")) {
    throw new ChatTransportError(new Error("대화 시작 응답을 확인하지 못했어요. 다시 시도해 주세요."));
  }
  return result;
}
export async function deleteChatSession(sessionId: SessionId) {
  const result = await send("/api/sessions/current", "DELETE", {
    headers: { "x-sejong-session-id": sessionId },
  });
  if (result.status !== "deleted") throw new Error(result.message ?? "대화를 초기화하지 못했어요.");
}
/** Use the shared session row, including turns checkpointed by another tab. */
export function previewContextAnswerIds(turns: readonly Conversation[], through?: number): string[] {
  const ids = new Set<string>();
  for (const turn of turns) {
    if (turn.status === "answered" && !turn.fixed && turn.answer?.answerId &&
        turn.answer.personaVersion !== "voice" && turn.answer.personaVersion !== "sample" &&
        (through === undefined || turnSurvives(turn.observedArchiveOrder, through))) {
      ids.add(turn.answer.answerId);
    }
  }
  return [...ids].slice(-MAX_TURN_REQUESTS_PER_SESSION);
}

export async function requestTurn(
  request: TurnRequest, signal: AbortSignal, binding?: SessionBinding | null, contextAnswerIds?: readonly string[], contextVoiceTurns?: ConversationContext["contextVoiceTurns"],
): Promise<TurnResponse> {
  const body = binding ? { ...request, contextAnswerIds, ...(contextVoiceTurns ? { contextVoiceTurns } : {}) } : request;
  const result = await send("/api/turns", "POST", { body, signal, ...(binding ? { headers: sessionHeaders(binding) } : {}) });
  // Authentication may fail before the server can read a request ID.
  if (result.status === "failed" && result.requestId === null) result.requestId = request.requestId;
  if (result.requestId !== request.requestId || !["approved", "failed", "cancelled"].includes(result.status)) throw new Error("Invalid turn response");
  if (result.status === "approved" && (!result.answer || typeof result.answer.text !== "string" || !Array.isArray(result.answer.sources))) throw new Error("Invalid answer");
  return result;
}

export function previewVoiceContext(turns: readonly Conversation[], through?: number): NonNullable<ConversationContext["contextVoiceTurns"]> {
  return turns.filter(turn => turn.status === "answered" && turn.answer?.personaVersion === "voice" &&
    (through === undefined || turnSurvives(turn.observedArchiveOrder, through)))
    .slice(-10).map(turn => ({ question: turn.question, text: turn.answer!.text }));
}
export async function cancelTurn(id: string, binding?: SessionBinding | null) { await send(`/api/requests/${encodeURIComponent(id)}`, "DELETE", binding ? { headers: sessionHeaders(binding) } : {}); }
