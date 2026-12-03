"use client";

import { useCallback, useEffect, useRef } from "react";
import { createPreviewStarter, notifyPreview, previewSessions } from "../chat/session-v2";
import { useSpeechEngineVoice } from "./use-speech-engine-voice";
import { VOICE_ERROR_MESSAGES, canStartVoice, type VoicePhase } from "./voice-state";

const PHASE_LABEL: Record<VoicePhase, string> = {
  idle: "대기 중",
  requestingMic: "마이크 확인 중",
  connecting: "연결 중",
  listening: "듣는 중",
  thinking: "답변 준비 중",
  speaking: "답변 중",
  ending: "종료 중",
  ended: "대화 종료",
  error: "오류",
};

/**
 * 음성 연결 담당 시험 화면. 실제 서비스 화면은 #93/PR #94(/realtime-poc)이며,
 * 이 화면은 Speech Engine 연결·마이크·끼어들기만 확인하려고 둔다.
 */
export function RealtimeVoiceTest() {
  const starter = useRef<ReturnType<typeof createPreviewStarter> | null>(null);
  const prepare = useCallback(async (signal: AbortSignal) => {
    const current = starter.current ??= createPreviewStarter();
    const binding = await current.start(current.capture(), { signal });
    notifyPreview("session");
    return binding;
  }, []);
  useEffect(() => {
    if (!previewSessions) return;
    const current = starter.current ??= createPreviewStarter();
    current.restore();
    const refresh = () => { void current.observe().catch(() => {}); };
    const leave = () => current.move();
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, []);
  const { state, start, stop } = useSpeechEngineVoice(undefined, previewSessions ? prepare : undefined);
  const error = state.error ? VOICE_ERROR_MESSAGES[state.error] : null;
  const canStart = canStartVoice(state.phase);
  const t = state.timing;

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col gap-4 p-4">
      <h1 className="text-xl font-semibold">실시간 음성 연결 시험</h1>
      <p className="text-sm text-neutral-600">
        대화 시작 → 말하기 → 세종 답변이 나오는 중에 다시 말해서 답변이 멈추는지 확인합니다.
      </p>
      <p className="text-sm text-neutral-600">
        상태가 &lsquo;듣는 중&rsquo;으로 바뀐 뒤에 말해 주세요. 스피커와 이어폰으로 각각 시험하면 끼어들 때 앞부분이 빠지는 원인을 나눠 볼 수 있어요.
        주소 뒤에 <code>?bargein=off</code>를 붙이면 브라우저 먼저 감지를 끄고 비교할 수 있어요.
      </p>

      <div className="flex gap-2">
        <button
          type="button"
          className="rounded bg-neutral-900 px-4 py-2 text-white disabled:opacity-40"
          onClick={() => void start()}
          disabled={!canStart}
        >
          대화 시작
        </button>
        <button
          type="button"
          className="rounded border px-4 py-2 disabled:opacity-40"
          onClick={() => void stop()}
          disabled={canStart && state.phase !== "error"}
        >
          대화 종료
        </button>
      </div>

      <p role="status" aria-live="polite" className="text-lg font-medium">
        상태: {PHASE_LABEL[state.phase]}
      </p>

      {error && (
        <div role="alert" className="rounded border border-red-300 bg-red-50 p-3">
          <p className="font-semibold">{error.title}</p>
          <p className="text-sm">{error.message}</p>
        </div>
      )}

      <ol className="flex flex-col gap-2">
        {state.lines.map((line, index) => (
          <li key={index} className={line.role === "user" ? "self-end rounded bg-blue-50 p-2" : "rounded bg-neutral-100 p-2"}>
            <span className="mr-2 text-xs text-neutral-500">{line.role === "user" ? "나" : "세종"}</span>
            {line.text}
          </li>
        ))}
      </ol>

      <dl className="grid grid-cols-2 gap-1 text-sm text-neutral-700">
        <dt>연결까지</dt>
        <dd>{t.startedAt !== null && t.connectedAt !== null ? `${Math.round(t.connectedAt - t.startedAt)}ms` : "-"}</dd>
        <dt>연결 → 듣기 준비</dt>
        <dd>
          {t.connectedAt !== null && t.readyAt !== null ? `${Math.round(t.readyAt - t.connectedAt)}ms` : "-"}
          {t.readyByFallback ? " (준비 신호 없음, 대기 후 전환)" : ""}
        </dd>
        <dt>사용자 메시지 이벤트 → 답변 상태 이벤트</dt>
        <dd>{t.lastResponseLatencyMs !== null ? `${t.lastResponseLatencyMs}ms` : "-"}</dd>
        <dt>끼어들기 횟수 (엔진 신호)</dt>
        <dd>{state.interruptions}</dd>
        <dt>브라우저가 먼저 감지해 소리를 줄인 횟수</dt>
        <dd>
          {state.localBargeIns}
          {state.falseLocalBargeIns > 0 ? ` (잘못 감지 ${state.falseLocalBargeIns})` : ""}
        </dd>
        <dt>브라우저 감지 → 엔진 끼어들기 신호</dt>
        <dd>{t.lastBargeInDelayMs !== null ? `${t.lastBargeInDelayMs}ms` : "-"}</dd>
        <dt>앞부분이 잘린 질문 (&ldquo;…&rdquo;로 시작)</dt>
        <dd>{state.truncatedUserTurns}</dd>
        <dt>대화 ID</dt>
        <dd className="truncate">{state.conversationId ?? "-"}</dd>
      </dl>
    </main>
  );
}
