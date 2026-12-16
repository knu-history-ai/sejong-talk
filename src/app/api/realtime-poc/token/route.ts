import { NextResponse, type NextRequest } from "next/server";
import { checkSessionOrigin, getSessionHttpConfig, requireSession, sessionErrorResponse } from "@/server/sessions/http";
import { SessionError, isSessionError, type SessionHandle } from "@/server/sessions/store";
import { getSessionStore } from "@/server/sessions/runtime";
import { registerVoiceRoom } from "@/server/realtime-poc/timing-access";
import { TokenRateLimit, issueConversationToken, readTokenConfig } from "@/server/realtime-poc/token";
import { isConversationContext, type ConversationContext } from "@/lib/conversation-context";
import { readBoundedJson } from "@/server/realtime-poc/bridge-http";
import { registerVoiceContext, revokeVoiceContext } from "@/server/realtime-poc/conversation-bridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const state = globalThis as typeof globalThis & { sejongRealtimeTokenLimit?: TokenRateLimit };

export async function POST(request: NextRequest) {
  const headers = { "Cache-Control": "no-store" };
  let preview = false;
  let session: SessionHandle | undefined;
  let context: ConversationContext = { contextAnswerIds: [] };
  try {
    const config = getSessionHttpConfig(request);
    preview = Boolean(config.cookiePath);
    if (preview) session = requireSession(request, getSessionStore(), config);
    else checkSessionOrigin(request, config);
    if (preview && request.headers.get("content-type")) {
      try {
        const body = await readBoundedJson(request);
        if (!isConversationContext(body)) throw new Error("INVALID_INPUT");
        context = body;
      } catch { throw new SessionError("INVALID_INPUT", 400, "대화 문맥 형식을 확인해 주세요."); }
    }
  } catch (error) {
    if (preview) return sessionErrorResponse(error);
    const status = isSessionError(error) ? error.httpStatus : 403;
    return NextResponse.json({ code: "FORBIDDEN", message: "허용된 서비스 화면에서 다시 시도해 주세요." }, { status, headers });
  }
  const config = readTokenConfig();
  state.sejongRealtimeTokenLimit ??= new TokenRateLimit(config.perMinute);
  const result = await issueConversationToken(config, state.sejongRealtimeTokenLimit);
  try {
    const active = session?.assertActive();
    if (active && result.ok && process.env.TEAM_VOICE_TIMING === "1") registerVoiceRoom(result.body.token, active.sessionId);
    if (session && result.ok && process.env.TEAM_VOICE_BRIDGE_SECRET) {
      const room = registerVoiceContext(result.body.token, session, context);
      return NextResponse.json({ ...result.body, room }, { status: result.status, headers });
    }
    return NextResponse.json(result.body, { status: result.status, headers });
  } catch (error) {
    return sessionErrorResponse(error);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const session = requireSession(request, getSessionStore(), getSessionHttpConfig(request));
    const body = await readBoundedJson(request, 512);
    if (typeof body?.room !== "string") return NextResponse.json({}, { status: 400 });
    revokeVoiceContext(body.room, session);
    return NextResponse.json({}, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return sessionErrorResponse(error); }
}
