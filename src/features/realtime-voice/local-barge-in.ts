/**
 * 브라우저에서 먼저 하는 끼어들기 감지(로컬 끼어들기).
 *
 * 문제(1·2차 시험): 세종 답변 도중 말하면 "…창조하신 이유가 궁금해요"처럼 앞부분이 빠진다.
 * 앞의 "…"는 ElevenLabs 음성 인식이 붙인 표시로, 엔진이 끼어들기라고 판단한 시점부터 새로 받아 적어
 * 판단 전에 한 말이 버려졌다는 뜻이다. 엔진 설정에는 이 판단 시간을 줄이는 항목이 없다.
 *
 * 대응: 답변 재생 중 마이크 소리가 일정 크기 이상으로 이어지면 엔진 판단을 기다리지 않고 답변 소리를 바로 줄인다.
 * - 스피커에서 나오는 세종 목소리와 사용자 목소리가 겹치는 시간이 짧아져, 브라우저 에코 제거가 사용자 말 앞부분을
 *   깎는 일이 줄고 엔진이 사용자 말을 더 빨리·깨끗하게 받는다.
 * - 사용자는 말을 꺼내자마자 답변이 멈추는 것을 느낀다.
 * 잘못 감지했으면(엔진 끼어들기 신호가 오지 않으면) 잠시 뒤 소리를 되돌린다.
 *
 * 마이크 크기(getInputVolume)는 SDK가 0~1로 주는 값이다. 실제 기기 값은 아직 측정하지 못했으므로
 * 기본값은 보수적으로 두고, 시험 때 주소 뒤 ?bargeinLevel=0.3 처럼 바꿔 볼 수 있게 한다.
 */

export type LocalBargeInConfig = {
  /** 마이크 크기를 확인하는 간격(ms) */
  intervalMs: number;
  /** 이 크기 이상이어야 사용자 말로 본다(0~1) */
  minLevel: number;
  /** 답변 중 평소 마이크 크기(에코가 남은 크기)보다 이만큼 더 커야 사용자 말로 본다 */
  marginOverEcho: number;
  /** 이 시간 이상 이어져야 감지한다(ms). 기침·물건 소리 같은 짧은 소리는 무시한다 */
  onsetMs: number;
  /** 줄인 뒤 이 시간 안에 엔진 끼어들기 신호가 없으면 잘못 감지한 것으로 보고 되돌린다(ms) */
  holdMs: number;
  /** 엔진 끼어들기 신호 뒤에도 '듣는 중' 전환이 오지 않을 때 되돌리기까지의 최대 시간(ms) */
  confirmedMaxMs: number;
  /** 줄일 때의 답변 음량(0이면 완전히 끔) */
  duckVolume: number;
};

export const DEFAULT_LOCAL_BARGE_IN: LocalBargeInConfig = {
  intervalMs: 50,
  minLevel: 0.25,
  marginOverEcho: 0.12,
  onsetMs: 150,
  holdMs: 1500,
  confirmedMaxMs: 4000,
  duckVolume: 0,
};

export type RestoreReason = "falseAlarm" | "agentStopped" | "confirmedTimeout" | "disposed";

export type LocalBargeInDeps = {
  getInputVolume: () => number;
  setVolume: (volume: number) => void;
  now: () => number;
  setIntervalFn: (fn: () => void, ms: number) => unknown;
  clearIntervalFn: (handle: unknown) => void;
  onDuck: (at: number) => void;
  onRestore: (at: number, reason: RestoreReason) => void;
  config?: Partial<LocalBargeInConfig>;
};

export type LocalBargeIn = {
  /** SDK 모드 변화(speaking/listening)를 알린다. 답변 중일 때만 마이크를 본다. */
  setAgentSpeaking(speaking: boolean): void;
  /**
   * 엔진의 끼어들기 신호가 왔다. 줄인 상태를 확정한다.
   * 이 신호와 짝이 되는(아직 확정 전인) 로컬 감지가 있으면 그 시각을, 없으면 null을 돌려준다.
   */
  engineInterrupted(): number | null;
  dispose(): void;
  readonly ducked: boolean;
};

export function createLocalBargeIn(deps: LocalBargeInDeps): LocalBargeIn {
  const config = { ...DEFAULT_LOCAL_BARGE_IN, ...deps.config };
  let loop: unknown = null;
  let speaking = false;
  let ducked = false;
  let confirmed = false;
  let duckedAt = 0;
  let confirmedAt = 0;
  let aboveMs = 0;
  /** 문턱값을 넘은 동안의 가장 큰 마이크 크기. 잘못 감지였으면 이 크기를 에코로 배운다. */
  let onsetPeak = 0;
  let duckLevel = 0;
  let echoFloor = 0;

  const readVolume = () => {
    try {
      const v = deps.getInputVolume();
      return Number.isFinite(v) ? v : 0;
    } catch {
      return 0;
    }
  };

  const applyVolume = (volume: number) => {
    try {
      deps.setVolume(volume);
    } catch {
      // 음량 조절 실패는 대화를 멈출 이유가 아니다.
    }
  };

  const stopLoop = () => {
    if (loop !== null) deps.clearIntervalFn(loop);
    loop = null;
  };

  const restore = (reason: RestoreReason) => {
    if (!ducked) return;
    ducked = false;
    confirmed = false;
    aboveMs = 0;
    onsetPeak = 0;
    // 엔진 신호가 없었다면 감지를 일으킨 소리는 사용자 말이 아니라 스피커 에코였다고 본다.
    // 문턱값이 minLevel에 묶여 있어 에코 크기를 배우지 못하면, 같은 에코로 계속 다시 줄이게 된다.
    if (reason === "falseAlarm") echoFloor = Math.max(echoFloor, duckLevel);
    applyVolume(1);
    deps.onRestore(deps.now(), reason);
  };

  const tick = () => {
    const at = deps.now();
    if (ducked) {
      if (!confirmed && at - duckedAt >= config.holdMs) restore("falseAlarm");
      else if (confirmed && at - confirmedAt >= config.confirmedMaxMs) restore("confirmedTimeout");
      return;
    }
    if (!speaking) return;
    const level = readVolume();
    const threshold = Math.max(config.minLevel, echoFloor + config.marginOverEcho);
    if (level >= threshold) {
      aboveMs += config.intervalMs;
      onsetPeak = Math.max(onsetPeak, level);
      if (aboveMs >= config.onsetMs) {
        ducked = true;
        confirmed = false;
        duckedAt = at;
        duckLevel = onsetPeak;
        applyVolume(config.duckVolume);
        deps.onDuck(at);
      }
      return;
    }
    aboveMs = 0;
    onsetPeak = 0;
    // 사용자 말이 아닌 동안의 크기로 '답변 중 평소 크기'를 천천히 따라간다(에코가 줄면 다시 내려간다).
    echoFloor = echoFloor * 0.9 + level * 0.1;
  };

  const ensureLoop = () => {
    if (loop === null) loop = deps.setIntervalFn(tick, config.intervalMs);
  };

  return {
    setAgentSpeaking(next) {
      if (next === speaking) return;
      speaking = next;
      if (next) {
        aboveMs = 0;
        onsetPeak = 0;
        // echoFloor는 지우지 않는다. 같은 대화에서는 스피커·마이크가 같고, WebRTC에서는 한 답변 안에서도
        // speaking/listening이 오갈 수 있어 매번 0으로 되돌리면 배운 에코를 잃고 다시 잘못 감지한다.
        // 이전 끼어들기 뒤 줄인 상태가 남아 있으면 새 답변 전에 되돌린다.
        restore("agentStopped");
        ensureLoop();
        return;
      }
      // 답변이 끝나거나 끊겨 '듣는 중'이 되면 소리를 되돌리고 마이크 확인을 멈춘다.
      restore("agentStopped");
      stopLoop();
    },
    engineInterrupted() {
      if (!ducked || confirmed) return null;
      confirmed = true;
      confirmedAt = deps.now();
      ensureLoop();
      return duckedAt;
    },
    dispose() {
      restore("disposed");
      stopLoop();
      speaking = false;
    },
    get ducked() {
      return ducked;
    },
  };
}

/** 주소의 ?bargein=off 로 끄고, ?bargeinLevel=0.3 으로 감지 크기를 바꾼다(시험용 비교). */
export function readLocalBargeInOptions(search: string | undefined): { enabled: boolean; config: Partial<LocalBargeInConfig> } {
  const params = new URLSearchParams(search ?? "");
  const enabled = params.get("bargein") !== "off";
  const level = Number(params.get("bargeinLevel"));
  const config: Partial<LocalBargeInConfig> = {};
  if (params.has("bargeinLevel") && Number.isFinite(level) && level > 0 && level < 1) config.minLevel = level;
  return { enabled, config };
}
