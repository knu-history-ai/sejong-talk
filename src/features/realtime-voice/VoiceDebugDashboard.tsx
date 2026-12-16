"use client";

import { useEffect, useState } from "react";
import { appPath } from "../../lib/app-scope";
import { readPreviewSession } from "../chat/session-v2";
import { debugStorageKey, readDebugRows, pruneDebugStorage, sanitizeDebugRows, summarizeDebugRows, parseDebugReport,
  debugDevices as devices, debugAudioModes as audioModes, debugRevision as revision, type DebugRow, type DebugReport as Report } from "./debug-metrics";
import styles from "./voice-debug.module.css";

const ms = (v: number | null | undefined) => v == null ? "미측정" : `${v.toLocaleString("ko-KR", { maximumFractionDigits: 2 })} ms`;
const statuses = { approved: "성공", blocked: "검증 차단", failed: "실패", cancelled: "취소" };

export function VoiceDebugDashboard({ webRevision, voiceRevision }: { webRevision: string; voiceRevision: string }) {
  const [rows, setRows] = useState<DebugRow[]>([]);
  const [message, setMessage] = useState("현재 대화 세션을 확인하고 있습니다.");
  const [device, setDevice] = useState<string>(devices[0]);
  const [audio, setAudio] = useState<string>(audioModes[0]);
  const [baseline, setBaseline] = useState<Report | null>(null);
  const [fileError, setFileError] = useState("");
  useEffect(() => {
    let disposed = false;
    let running = false;
    const refresh = async () => {
      if (running) return;
      running = true;
      try {
        const status = await readPreviewSession();
        if (disposed) return;
        if (!status.session) {
          setRows([]); setMessage("같은 브라우저의 대화 탭에서 대화를 시작해 주세요."); return;
        }
        const key = await debugStorageKey(status.session.sessionId, status.generation, appPath(""));
        if (disposed) return;
        pruneDebugStorage(localStorage, appPath(""));
        const stored = readDebugRows(localStorage, key);
        setRows(stored);
        setMessage(stored.length ? "현재 대화의 측정값 · 2초마다 갱신" : "같은 브라우저의 다른 탭에서 음성 질문을 하면 여기에 표시됩니다.");
      } catch {
        if (!disposed) { setRows([]); setMessage("대화 세션 또는 브라우저 저장 공간을 확인하지 못했습니다. 같은 브라우저에서 대화를 시작해 주세요."); }
      } finally { running = false; }
    };
    void refresh();
    const interval = setInterval(() => void refresh(), 2000);
    const onStorage = () => void refresh();
    window.addEventListener("storage", onStorage);
    return () => { disposed = true; clearInterval(interval); window.removeEventListener("storage", onStorage); };
  }, []);
  const summary = summarizeDebugRows(rows);
  const previous = baseline ? summarizeDebugRows(baseline.rows) : null;
  const sameConditions = baseline && device !== "미지정" && audio !== "미지정" && baseline.device === device && baseline.audio === audio;
  const exportReport = () => {
    const report: Report = {
      format: "sejong-voice-debug-v1", exportedAt: Date.now(), webRevision: revision(webRevision), voiceRevision: revision(voiceRevision),
      device, audio, rows: sanitizeDebugRows(rows),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = `voice-debug-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <main className={styles.dashboard}>
    <header className={styles.header}>
      <div><p className={styles.eyebrow}>세종톡 · 팀 디버그</p><h1>음성 지연 대시보드</h1><p role="status">{message}</p></div>
      <a href={appPath("/realtime-poc")} target="_blank" rel="noreferrer">대화 화면 열기 ↗</a>
    </header>
    <p className={styles.versions}>웹 {revision(webRevision)} · 음성 서버 {revision(voiceRevision)}</p>
    <div className={styles.cards}>
      <Stat label="수집한 질문" value={String(summary.total)} />
      <Stat label="서버 성공" value={`${summary.approved} / ${summary.total}`} />
      <Stat label="실패 · 취소 · 검증 차단" value={`${summary.failed} · ${summary.cancelled} · ${summary.blocked}`} />
      <Stat label="서버 결과 미확인" value={String(summary.unconfirmed)} />
      <Stat label="음성 데이터 감지 p50 / p90" value={`${ms(summary.p50)} / ${ms(summary.p90)}`} />
    </div>
    <section className={styles.section} aria-labelledby="measurement-meaning">
      <h2 id="measurement-meaning">측정 기준</h2>
      <p>p50·p90은 서버가 성공으로 끝난 질문 중 <strong>인식 문장 수신 → 첫 음성 데이터 감지</strong>가 측정된 {summary.audioMeasured}건만 사용합니다. 실패·취소·미측정 건수는 별도로 표시합니다.</p>
      <p>SDK 발화 상태와 음성 데이터 감지는 실제 스피커의 첫 소리와 다릅니다. 실제 첫 소리는 미측정이며, 발화와 스피커 소리를 함께 녹음해 별도로 확인해야 합니다. 서버 전체·첫 텍스트·브라우저 구간은 서로 겹치므로 합산하지 않습니다.</p>
      <p>같은 대화 세션의 최근 100건을 최대 24시간 보관합니다. 대화 원문·음성·세션 인증값은 측정 자료에 저장하지 않습니다.</p>
    </section>
    <section className={styles.section} aria-labelledby="turn-metrics">
      <h2 id="turn-metrics">질문별 측정</h2>
      <div className={styles.scroll}><table>
        <caption>단위 ms · 최장 단계는 측정된 사료 조회·모델·검증 중에서 비교합니다.</caption>
        <thead><tr>{["질문", "수집 시각", "서버 결과", "말끝 추정→인식", "인식→음성 데이터", "인식→SDK 발화", "실제 첫 소리", "사료 조회", "Bedrock", "검증", "서버 전체", "첫 텍스트", "서버 최장 단계", "브라우저 상태"].map(s => <th key={s} scope="col">{s}</th>)}</tr></thead>
        <tbody>{rows.length ? rows.map(row => {
          const stages = [["사료 조회", row.server?.retrievalMs], ["Bedrock", row.server?.bedrockMs], ["검증", row.server?.validationMs]] as const;
          const longest = [...stages].filter(([, value]) => value != null).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))[0];
          return <tr key={row.id}>
            <th scope="row">{row.number}</th><td>{new Date(row.capturedAt).toLocaleTimeString("ko-KR")}</td><td>{row.server?.finished ? statuses[row.server.status] : row.serverRead === "unavailable" ? "미확인" : "수집 중"}</td>
            {[row.micToFinalMs, row.audioDataMs, row.speakingMs, row.speakerStartMs, row.server?.retrievalMs, row.server?.bedrockMs, row.server?.validationMs, row.server?.totalMs, row.server?.firstTextMs].map((v, i) => <td key={i}>{ms(v)}</td>)}
            <td>{longest?.[0] ?? "미측정"}</td><td>{{ waiting: "음성 대기", "audio-detected": "음성 데이터 감지", "connection-error": "연결 오류", ended: "음성 종료" }[row.client]}</td>
          </tr>;
        }) : <tr><td colSpan={14}>수집된 측정값이 없습니다. 음성 질문 후 확인해 주세요.</td></tr>}</tbody>
      </table></div>
    </section>
    <section className={styles.section} aria-labelledby="compare-metrics">
      <h2 id="compare-metrics">측정 자료 저장과 전후 비교</h2>
      <div className={styles.controls}>
        <label>기기·브라우저<select value={device} onChange={e => setDevice(e.target.value)}>{devices.map(v => <option key={v}>{v}</option>)}</select></label>
        <label>재생 환경<select value={audio} onChange={e => setAudio(e.target.value)}>{audioModes.map(v => <option key={v}>{v}</option>)}</select></label>
        <button onClick={exportReport} disabled={!rows.length}>현재 측정 JSON 저장</button>
        <label>이전 측정 JSON<input type="file" accept="application/json,.json" onChange={async e => {
          const file = e.target.files?.[0]; if (!file) return;
          try { if (file.size > 1_000_000) throw new Error("1MB 이하의 측정 파일을 선택해 주세요."); setBaseline(parseDebugReport(JSON.parse(await file.text()))); setFileError(""); }
          catch (error) { setBaseline(null); setFileError(error instanceof Error ? error.message : "파일을 읽지 못했습니다."); }
        }} /></label>
      </div>
      {fileError && <p role="alert">{fileError}</p>}
      {baseline && previous ? <>
        <p>이전 웹 {baseline.webRevision} · 음성 {baseline.voiceRevision} · {baseline.device} · {baseline.audio}</p>
        <p>{sameConditions ? "기기·재생 환경 표기가 일치합니다. 같은 질문·네트워크·설정으로 측정했는지도 확인해 주세요." : "기기·재생 환경이 다르거나 미지정입니다. 동일 조건의 개선 효과로 해석하지 마세요."}</p>
        <table className={styles.comparison}><thead><tr><th>항목</th><th>이전</th><th>현재</th></tr></thead><tbody>
          <tr><th>성공 / 전체</th><td>{previous.approved} / {previous.total}</td><td>{summary.approved} / {summary.total}</td></tr>
          <tr><th>실패 / 취소 / 검증 차단 / 미확인</th><td>{previous.failed} / {previous.cancelled} / {previous.blocked} / {previous.unconfirmed}</td><td>{summary.failed} / {summary.cancelled} / {summary.blocked} / {summary.unconfirmed}</td></tr>
          <tr><th>음성 데이터 측정 건수</th><td>{previous.audioMeasured}</td><td>{summary.audioMeasured}</td></tr>
          <tr><th>p50 / p90</th><td>{ms(previous.p50)} / {ms(previous.p90)}</td><td>{ms(summary.p50)} / {ms(summary.p90)}</td></tr>
        </tbody></table>
      </> : <p>이전 실측 파일을 불러오면 현재 세션과 비교합니다. 이전 측정값이 없으면 개선 수치를 만들지 않습니다.</p>}
    </section>
  </main>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className={styles.stat}><span>{label}</span><strong>{value}</strong></div>;
}
