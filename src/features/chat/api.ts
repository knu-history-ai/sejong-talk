import { appPath } from "../../lib/app-scope";
import type { CreateSessionResponse, SessionId, SessionStartAttempt, TurnRequest, TurnResponse } from "@/contracts";

export class ChatTransportError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "네트워크 연결을 확인해 주세요.", { cause });
  }
}

export function newChatStartAttempt(): SessionStartAttempt {
  return { id: crypto.randomUUID(), proof: crypto.randomUUID() };
}

async function send(url: string, method: string, { body, signal, headers }: {
  body?: unknown; signal?: AbortSignal; headers?: Record<string, string>;
} = {}) {
  const response = await fetch(appPath(url), { method, credentials: "same-origin", cache: "no-store", signal,
    headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(error => { throw new ChatTransportError(error); });
  const result = await response.json().catch(error => {
    if (error?.name === "TypeError") throw new ChatTransportError(error);
    throw error;
  });
  if (!result || typeof result.status !== "string") throw new Error("Invalid API response");
  if (!response.ok && result.status !== "failed") throw new Error("API failed");
  return result;
}

export async function createChatSession({ id, proof }: SessionStartAttempt): Promise<CreateSessionResponse> {
  const result = await send("/api/sessions", "POST", {
    body: { characterId: "sejong" },
    headers: { "x-sejong-start-id": id, "x-sejong-start-proof": proof },
  });
  if (result.status !== "created") throw new Error(result.message ?? "대화를 시작하지 못했어요.");
  return result;
}
export async function deleteChatSession(sessionId: SessionId) {
  const result = await send("/api/sessions/current", "DELETE", {
    headers: { "x-sejong-session-id": sessionId },
  });
  if (result.status !== "deleted") throw new Error(result.message ?? "대화를 초기화하지 못했어요.");
}
export async function requestTurn(request: TurnRequest, signal: AbortSignal): Promise<TurnResponse> {
  const result = await send("/api/turns", "POST", { body: request, signal });
  // Authentication may fail before the server can read a request ID.
  if (result.status === "failed" && result.requestId === null) result.requestId = request.requestId;
  if (result.requestId !== request.requestId || !["approved", "failed", "cancelled"].includes(result.status)) throw new Error("Invalid turn response");
  if (result.status === "approved" && (!result.answer || typeof result.answer.text !== "string" || !Array.isArray(result.answer.sources))) throw new Error("Invalid answer");
  return result;
}
export async function cancelTurn(id: string) { await send(`/api/requests/${encodeURIComponent(id)}`, "DELETE"); }
