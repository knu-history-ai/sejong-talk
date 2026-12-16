import { notFound } from "next/navigation";
import { VoiceDebugDashboard } from "@/features/realtime-voice/VoiceDebugDashboard";

export const dynamic = "force-dynamic";

export default function VoiceDebugPage() {
  if (process.env.TEAM_VOICE_TIMING !== "1") notFound();
  return <VoiceDebugDashboard webRevision={process.env.SEJONG_WEB_REVISION || "미확인"} voiceRevision={process.env.SEJONG_VOICE_REVISION || "미확인"} />;
}
