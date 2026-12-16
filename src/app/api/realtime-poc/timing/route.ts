import { type NextRequest, NextResponse } from "next/server";
import { getSessionHttpConfig, requireSession, sessionErrorResponse } from "@/server/sessions/http";
import { getSessionStore } from "@/server/sessions/runtime";
import { ownsVoiceRoom, roomPattern } from "@/server/realtime-poc/timing-access";

export const dynamic = "force-dynamic";
const reply = (status: number, data: unknown) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(request: NextRequest) {
  if (process.env.TEAM_VOICE_TIMING !== "1") return reply(404, {});
  const params = request.nextUrl.searchParams;
  const room = params.get("room") || "", event = params.get("event") || "", digest = params.get("digest") || "";
  const occurrence = params.get("occurrence") || "";
  if (!/^[1-9]\d{0,3}$/.test(occurrence) || !roomPattern.test(room) || !/^\d{1,12}$/.test(event) || !/^[a-f0-9]{64}$/.test(digest)) return reply(400, {});
  try {
    const config = getSessionHttpConfig(request);
    if (!["/sejong-review", "/sejong-latency"].includes(config.cookiePath || "")) return reply(404, {});
    const session = requireSession(request, getSessionStore(), config);
    if (!ownsVoiceRoom(room, session.assertActive().sessionId)) return reply(403, {});
    const url = new URL("/timing", process.env.TEAM_VOICE_INTERNAL_ORIGIN || "http://sejong-team-voice:3001");
    url.search = new URLSearchParams({ room, event, digest, occurrence }).toString();
    const upstream = await fetch(url, {
      cache: "no-store", signal: AbortSignal.timeout(2500),
    });
    if (upstream.status === 404) return reply(202, {});
    if (!upstream.ok) return reply(503, {});
    const report = await upstream.json();
    session.assertActive();
    return reply(200, report);
  } catch (error) {
    if (error instanceof Error && ["TimeoutError", "TypeError"].includes(error.name)) return reply(503, {});
    return sessionErrorResponse(error);
  }
}
