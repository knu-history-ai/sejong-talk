import { NextRequest } from "next/server";
import { browserSessionResponse, getSessionHttpConfig, sessionErrorResponse } from "@/server/sessions/http";
import { getSessionStore } from "@/server/sessions/runtime";

export const runtime = "nodejs";

async function handleBrowserSession(request: NextRequest) {
  try {
    return await browserSessionResponse(request, getSessionStore(), getSessionHttpConfig(request));
  } catch (error) {
    return sessionErrorResponse(error);
  }
}

export const GET = handleBrowserSession;
export const POST = handleBrowserSession;
