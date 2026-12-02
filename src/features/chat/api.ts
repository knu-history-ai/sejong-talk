import { appPath } from "../../lib/app-scope";
import type { CreateSessionResponse, ReusedSessionResponse, SessionId, TurnRequest, TurnResponse } from "@/contracts";

async function send(url: string, method: string, { body, signal, headers }: {
  body?: unknown; signal?: AbortSignal; headers?: Record<string, string>;
} = {}) {
  const response = await fetch(appPath(url), { method, credentials: "same-origin", cache: "no-store", signal,
    headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!result || typeof result.status !== "string") throw new Error("Invalid API response");
  if (!response.ok && result.status !== "failed") throw new Error("API failed");
  return result;
}

export async function createChatSession(): Promise<CreateSessionResponse | ReusedSessionResponse> {
  const body = { characterId: "sejong" };
  let result = await send("/api/sessions", "POST", { body });
  if (result.status === "failed" && result.code === "SESSION_EXPIRED") {
    // Send the browser's current cookie again without rotating it if it is now active.
    result = await send("/api/sessions", "POST", { body, headers: { "x-sejong-session-recovery": "1" } });
    if (result.status === "reused") return result;
  }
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
