import { readFile } from "node:fs/promises";
import { parseDebugReport, summarizeDebugRows } from "../src/features/realtime-voice/debug-metrics.ts";

const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
  console.error("사용법: node scripts/summarize-voice-debug.mjs before.json after.json");
  process.exitCode = 1;
} else {
  try {
    const load = async path => parseDebugReport(JSON.parse(await readFile(path, "utf8")));
    const before = await load(beforePath);
    const after = await load(afterPath);
    const a = summarizeDebugRows(before.rows), b = summarizeDebugRows(after.rows);
    const ms = value => value === null ? "미측정" : `${value.toLocaleString("ko-KR")} ms`;
    const sameConditions = before.device !== "미지정" && before.audio !== "미지정" && before.device === after.device && before.audio === after.audio;
    console.log([
      "# 세종톡 음성 지연 비교",
      "",
      `이전: 웹 ${before.webRevision}, 음성 ${before.voiceRevision}, ${before.device}, ${before.audio}`,
      `현재: 웹 ${after.webRevision}, 음성 ${after.voiceRevision}, ${after.device}, ${after.audio}`,
      "",
      "| 항목 | 이전 | 현재 |",
      "| --- | --- | --- |",
      `| 서버 성공 / 전체 | ${a.approved} / ${a.total} | ${b.approved} / ${b.total} |`,
      `| 실패 / 취소 / 검증 차단 | ${a.failed} / ${a.cancelled} / ${a.blocked} | ${b.failed} / ${b.cancelled} / ${b.blocked} |`,
      `| 결과 미확인 | ${a.unconfirmed} | ${b.unconfirmed} |`,
      `| 성공 중 음성 데이터 지연 측정 건수 | ${a.audioMeasured} | ${b.audioMeasured} |`,
      `| 인식 → 음성 데이터 p50 | ${ms(a.p50)} | ${ms(b.p50)} |`,
      `| 인식 → 음성 데이터 p90 | ${ms(a.p90)} | ${ms(b.p90)} |`,
      "",
      sameConditions ? "기기·재생 환경 표기가 같습니다. 동일 질문·네트워크·모델/음성 설정 여부는 별도로 확인해야 합니다."
        : "기기·재생 환경이 다르거나 미지정입니다. 동일 조건의 개선 효과로 해석하지 않습니다.",
      "서버가 성공으로 완료한 질문 중 음성 데이터 감지 시간이 있는 건만 p50·p90에 포함했습니다. 실패·취소·미측정 건수는 위에 별도로 남겼습니다.",
      "음성 데이터 감지는 실제 스피커의 첫 소리와 다르며, 실제 첫 소리는 미측정입니다. 서로 겹치는 구간은 합산하지 않았습니다.",
    ].join("\n"));
  } catch {
    // Do not include file contents, questions, or malformed imported values in errors.
    console.error("측정 파일을 읽지 못했습니다. 대시보드에서 내보낸 유효한 JSON 두 개를 지정해 주세요.");
    process.exitCode = 1;
  }
}
