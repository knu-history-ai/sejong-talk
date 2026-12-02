import { NextRequest } from "next/server";
import { getSessionHttpConfig, prepareSessionResponse, sessionErrorResponse } from "@/server/sessions/http";
import { getSessionStore } from "@/server/sessions/runtime";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  try {
    return await prepareSessionResponse(request, getSessionStore(), getSessionHttpConfig(request));
  } catch (error) {
    return sessionErrorResponse(error);
  }
}
