import { handleVoiceBridge } from "@/server/realtime-poc/bridge-http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = handleVoiceBridge;
