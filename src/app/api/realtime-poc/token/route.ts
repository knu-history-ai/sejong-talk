import { NextResponse, type NextRequest } from "next/server";
import { checkSessionOrigin, getSessionHttpConfig, requireSession, sessionErrorResponse } from "@/server/sessions/http";
import { isSessionError, type SessionHandle } from "@/server/sessions/store";
import { getSessionStore } from "@/server/sessions/runtime";
import { registerVoiceRoom } from "@/server/realtime-poc/timing-access";
import { TokenRateLimit, issueConversationToken, readTokenConfig } from "@/server/realtime-poc/token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const state = globalThis as typeof globalThis & { sejongRealtimeTokenLimit?: TokenRateLimit };

export async function POST(request: NextRequest) {
  const headers = { "Cache-Control": "no-store" };
  let preview = false;
  let session: SessionHandle | undefined;
  try {
    const config = getSessionHttpConfig(request);
    preview = Boolean(config.cookiePath);
    if (preview) session = requireSession(request, getSessionStore(), config);
    else checkSessionOrigin(request, config);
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
    return NextResponse.json(result.body, { status: result.status, headers });
  } catch (error) {
    return sessionErrorResponse(error);
  }
}
