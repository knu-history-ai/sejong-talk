"use client";

import { useEffect, useId, useState } from "react";
import { appPath } from "../../lib/app-scope";
import { sessionHeaders, type SessionBinding } from "../chat/session-v2";
import type { MeasuredVoiceTurn } from "./turn-timing";

type ServerTiming = { requestId: string; status: "approved" | "blocked" | "failed" | "cancelled"; retrievalMs: number | null; bedrockMs: number | null;
  validationMs: number | null; totalMs: number; firstTextMs: number | null; finished: boolean };

export function VoiceTimingPanel({ room, turn, binding }: { room: string | null; turn?: MeasuredVoiceTurn; binding?: SessionBinding | null }) {
  const { eventId, occurrence, question } = turn ?? {};
  const key = room + "/" + eventId + "/" + binding?.sessionId;
  const [result, setResult] = useState<{ key: string; report?: ServerTiming; unavailable?: boolean } | null>(null);
  const sessionId = binding?.sessionId, generation = binding?.generation;
  // Folded by default so the voice buttons stay close to the conversation; measuring keeps running while folded.
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  useEffect(() => {
    if (!room || eventId === undefined || !occurrence || !question || !sessionId || !generation) return;
    const headers = sessionHeaders({ sessionId, generation });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = performance.now() + 60000;
    const query = async () => {
      const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(question));
      const digest = Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, "0")).join("");
      const path = appPath("/api/realtime-poc/timing") + "?" + new URLSearchParams({ room, event: String(eventId), occurrence: String(occurrence), digest });
      async function read() {
        if (controller.signal.aborted) return;
        try {
          const response = await fetch(path, { signal: controller.signal, headers, cache: "no-store" });
          if (response.status === 200) {
            const report: ServerTiming = await response.json();
            if (controller.signal.aborted) return;
            setResult({ key, report });
            if (report.finished || report.firstTextMs !== null) return;
          } else if ([400, 401, 403, 404].includes(response.status)) { setResult({ key, unavailable: true }); return; }
        } catch { if (controller.signal.aborted) return; }
        if (performance.now() < deadline) timer = setTimeout(read, 550);
        else setResult({ key, unavailable: true });
      }
      await read();
    };
    void query().catch(() => { if (!controller.signal.aborted) setResult({ key, unavailable: true }); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [room, eventId, occurrence, question, key, sessionId, generation]);

  const current = result?.key === key ? result : null;
  const server = current?.report;
  const ms = (v?: number | null) => v == null ? "—" : v.toLocaleString("ko-KR", { maximumFractionDigits: 2 }) + " ms";
  return <section aria-label="음성 지연 측정" className="voice-timing" style={{ textAlign: "left" }}>
    <button type="button" className="voice-timing-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(value => !value)}>
      <strong>음성 지연 측정{turn && " · 질문 " + turn.number}</strong>
      <span className="voice-timing-action">{open ? "접기" : "펼치기"}</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
    </button>
    <div id={bodyId} className="voice-timing-body" hidden={!open}>
    {!turn ? <p>한 번 질문하면 브라우저와 서버에서 걸린 시간이 여기에 표시돼요.</p> : <>
      <p>{turn.question}</p>
      <table style={{ width: "100%", fontVariantNumeric: "tabular-nums" }}>
        <tbody>{([
          ["브라우저", "마이크 말끝 추정 → 인식 문장 수신", turn.micToFinalMs],
          ["브라우저", "인식 문장 수신 → 답변 음성 데이터 감지", turn.audioDataMs],
          ["브라우저", "인식 문장 수신 → SDK 발화 상태 전환", turn.speakingMs],
          ["서버", "사료 조회", server?.retrievalMs], ["서버", "Bedrock 호출", server?.bedrockMs],
          ["서버", "답변 검증", server?.validationMs], ["서버", "답변 생성 전체", server?.totalMs],
          ["서버", "인식 문장 수신 → 첫 답변 텍스트 전달", server?.firstTextMs],
        ] as const).map(([where, label, value]) => <tr key={label}><td>{where}</td><td>{label}</td><td style={{ textAlign: "right", whiteSpace: "nowrap" }}>{ms(value)}</td></tr>)}</tbody>
      </table>
      <small>{server ? "서버 처리 결과 " + ({ approved: "승인", blocked: "근거 확인 필요", failed: "실패", cancelled: "취소" }[server.status] || server.status) : current?.unavailable ? "이 질문의 서버 측정값을 확인하지 못했어요." : "서버 측정값을 기다리는 중이에요."} · — 측정값 없음</small>
    </>}
    <p><small>구간은 서로 겹칩니다. 실제 말끝부터 스피커의 첫 소리까지는 두 소리가 함께 담긴 녹음에서 확인하세요.</small></p>
    </div>
  </section>;
}
