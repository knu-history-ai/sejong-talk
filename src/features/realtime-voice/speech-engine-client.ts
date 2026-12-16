import { createTurnMeter } from "./turn-timing";
import type { ConversationContext } from "../../lib/conversation-context";
import { appPath } from "../../lib/app-scope";
import { sessionHeaders, type SessionBinding } from "../chat/session-v2";
import { createLocalBargeIn, readLocalBargeInOptions, type LocalBargeIn, type LocalBargeInConfig } from "./local-barge-in";
import type { VoiceErrorCode, VoiceEvent } from "./voice-state";

/**
 * 브라우저 ↔ ElevenLabs Speech Engine 연결.
 * - 마이크: 먼저 getUserMedia로 권한·장치를 확인한 뒤 바로 놓고, 실제 녹음·전송은 SDK가 맡는다.
 * - 음성: SDK(WebRTC)가 마이크 전송·답변 재생·끼어들기 감지를 한다.
 * - 끼어들기: 서버가 interruption 이벤트를 보내면 SDK가 재생을 멈춘다(output.interrupt).
 *   여기서는 그 이벤트를 화면 상태로 바꾸고, 시각만 기록한다.
 * - 준비: WebRTC에서는 onConnect가 엔진의 conversation_initiation_metadata보다 먼저 온다.
 *   준비 신호 전에 '듣는 중'을 띄우면 바로 말한 앞부분이 빠지므로, 두 신호가 모두 온 뒤 '듣는 중'으로 바꾼다.
 * API 키는 브라우저로 오지 않는다. 서버(/api/realtime-poc/token)가 짧게 쓰는 토큰만 준다.
 */

export const TOKEN_ENDPOINT = "/api/realtime-poc/token";

/** SDK에서 실제로 쓰는 부분만. 테스트에서 가짜로 바꿀 수 있게 최소로 둔다. */
export type VoiceSessionHandle = {
  endSession(): Promise<void>;
  /** 마이크 크기(0~1). 로컬 끼어들기 감지에 쓴다. */
  getInputVolume?(): number;
  /** 답변 음량(0~1). 로컬 끼어들기 때 줄인다. */
  setVolume?(options: { volume: number }): void;
};

export type SdkCallbacks = {
  onConnect?: (props: { conversationId: string }) => void;
  onDisconnect?: (details: { reason: "error" | "agent" | "user"; message?: string }) => void;
  onError?: (message: string, context?: unknown) => void;
  onMessage?: (props: { message: string; role?: string; source?: string; event_id?: number }) => void;
  onModeChange?: (prop: { mode: "speaking" | "listening" }) => void;
  onAudio?: (audio: string) => void;
  onInterruption?: (props: { event_id: number }) => void;
  /** 엔진이 대화를 시작할 준비를 마쳤다는 신호(conversation_initiation_metadata). 엔진의 client_events에 있어야 온다. */
  onConversationMetadata?: (props: unknown) => void;
};

export type StartSession = (options: {
  conversationToken: string;
  connectionType: "webrtc";
} & SdkCallbacks) => Promise<VoiceSessionHandle>;

export type SpeechEngineDeps = {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  isSecureContext?: boolean;
  fetchImpl?: typeof fetch;
  startSession?: StartSession;
  binding?: SessionBinding | null;
  context?: ConversationContext;
  measureTurns?: boolean;
  now?: () => number;
  /** 준비 신호가 오지 않을 때 '듣는 중'으로 넘어가기까지 기다리는 시간(ms). 테스트에서 줄인다. */
  readyFallbackMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  /** 로컬 끼어들기 감지. 비우면 주소(?bargein=off, ?bargeinLevel=)에서 읽고 기본은 켬 */
  localBargeIn?: { enabled: boolean; config?: Partial<LocalBargeInConfig> };
};

/** 엔진 설정에서 준비 신호가 빠졌거나 늦을 때 연결 중 화면에 머물지 않도록 하는 대기 시간 */
export const READY_FALLBACK_MS = 4000;

export class VoiceStartError extends Error {
  constructor(readonly code: VoiceErrorCode, message?: string) {
    super(message ?? code);
    this.name = "VoiceStartError";
  }
}

/** getUserMedia 오류 이름 → 화면 오류 코드 */
export function classifyMicError(error: unknown): VoiceErrorCode {
  const name = typeof error === "object" && error && "name" in error ? String(error.name) : "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return "micDenied";
  return "micUnavailable";
}

export async function checkMicrophone(deps: SpeechEngineDeps): Promise<void> {
  if (deps.isSecureContext === false) throw new VoiceStartError("insecureContext");
  if (!deps.getUserMedia) throw new VoiceStartError("micUnavailable");
  let stream: MediaStream;
  try {
    stream = await deps.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (error) {
    throw new VoiceStartError(classifyMicError(error));
  }
  // 권한만 확인하고 바로 놓는다. SDK가 세션 시작 때 다시 연다.
  for (const track of stream.getTracks()) track.stop();
}

export async function fetchConversationToken(fetchImpl: typeof fetch, signal?: AbortSignal, binding?: SessionBinding | null,
  context?: ConversationContext, onRoom?: (room: string) => void): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(appPath(TOKEN_ENDPOINT), {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      signal,
      ...(binding ? { headers: { ...sessionHeaders(binding), "Content-Type": "application/json" },
        body: JSON.stringify(context ?? { contextAnswerIds: [] }) } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new VoiceStartError("tokenFailed");
  }
  if (binding && (response.status === 401 || response.status === 409)) throw new VoiceStartError("sessionExpired");
  if (response.status === 404 || response.status === 503) {
    const body = await response.json().catch(() => null);
    if (body?.code === "REALTIME_POC_DISABLED" || body?.code === "REALTIME_POC_NOT_CONFIGURED") throw new VoiceStartError("pocDisabled");
    throw new VoiceStartError("tokenFailed");
  }
  if (!response.ok) throw new VoiceStartError("tokenFailed");
  const body = await response.json().catch(() => null);
  if (typeof body?.token !== "string" || !body.token) throw new VoiceStartError("tokenFailed");
  if (typeof body.room === "string") onRoom?.(body.room);
  return body.token;
}

export type VoiceController = {
  /** 사용자가 종료를 누름. 여러 번 불러도 안전하다. */
  stop(): Promise<void>;
  /** 화면 상태는 그대로 두고 연결·마이크만 정리한다(오류 뒤 정리, 화면 이탈). */
  dispose(): Promise<void>;
};

/**
 * 대화를 시작한다. 상태 변화는 모두 dispatch로 알린다.
 * 반환된 controller.stop()으로 끝낸다. 시작 도중 stop()을 부르면 연결되자마자 닫는다.
 */
export function startSpeechEngineVoice(onEvent: (event: VoiceEvent) => void, deps: SpeechEngineDeps): VoiceController {
  const now = deps.now ?? (() => performance.now());
  const abort = new AbortController();
  let session: VoiceSessionHandle | null = null;
  let stopped = false;
  let bridgeRoom: string | undefined;
  let silent = false; // dispose() 뒤에는 SDK 이벤트로 화면을 바꾸지 않는다.
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let connectedSeen = false;
  let metadataSeen = false;
  let readySent = false;
  let readyTimer: unknown = null;

  const cancelReadyTimer = () => {
    if (readyTimer !== null) clearTimer(readyTimer);
    readyTimer = null;
  };
  /** 연결과 준비 신호가 모두 왔을 때(또는 대기 시간이 지났을 때) 한 번만 '듣는 중'으로 바꾼다. */
  const markReady = (fallback: boolean) => {
    if (readySent || !connectedSeen || stopped) return;
    readySent = true;
    cancelReadyTimer();
    dispatch({ type: "ready", at: now(), fallback });
  };
  /** 사용자 발화·답변 이벤트가 왔다면 엔진은 이미 준비된 것이다. */
  const ensureReady = () => markReady(!metadataSeen);

  const bargeInOptions =
    deps.localBargeIn ?? readLocalBargeInOptions(typeof location === "undefined" ? undefined : location.search);
  let bargeIn: LocalBargeIn | null = null;
  let agentSpeaking = false;
  /** 세션이 마이크 크기·음량 조절을 지원할 때만 로컬 끼어들기 감지를 만든다. */
  const attachBargeIn = (handle: VoiceSessionHandle) => {
    if (!bargeInOptions.enabled || bargeIn || !handle.getInputVolume || !handle.setVolume) return;
    const getInputVolume = handle.getInputVolume.bind(handle);
    const setVolume = handle.setVolume.bind(handle);
    bargeIn = createLocalBargeIn({
      getInputVolume,
      setVolume: (volume) => setVolume({ volume }),
      now,
      setIntervalFn: deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms)),
      clearIntervalFn: deps.clearIntervalFn ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>)),
      onDuck: (at) => dispatch({ type: "localBargeIn", at }),
      onRestore: (at, reason) => {
        // 엔진 신호 없이 되돌린 경우(에코든, 엔진이 늦었든) 모두 시험 기록의 '잘못 감지'로 센다.
        if (reason === "falseAlarm" || reason === "noEngineSignal") dispatch({ type: "localBargeInFalse", at });
      },
      config: bargeInOptions.config,
    });
    if (agentSpeaking) bargeIn.setAgentSpeaking(true);
  };

  const dispatch = (event: VoiceEvent) => {
    if (!silent) onEvent(event);
  };

  const meter = deps.measureTurns ? createTurnMeter(turn => dispatch({ type: "measuredTurn", turn })) : null;
  let sampleTimer: ReturnType<typeof setInterval> | undefined;
  const stopMeter = () => { clearInterval(sampleTimer); sampleTimer = undefined; };
  dispatch({ type: "start", at: now() });

  const ready = (async () => {
    try {
      await checkMicrophone(deps);
      if (stopped) return;
      dispatch({ type: "micGranted" });
      if (!deps.fetchImpl || !deps.startSession) throw new VoiceStartError("connectFailed");
      const token = await fetchConversationToken(deps.fetchImpl, abort.signal, deps.binding, deps.context, room => { bridgeRoom = room; });
      if (stopped) return;
      let started: VoiceSessionHandle;
      try {
        started = await deps.startSession({
          conversationToken: token,
          connectionType: "webrtc",
          onConnect: ({ conversationId }) => {
            connectedSeen = true;
            dispatch({ type: "connected", conversationId, at: now() });
            if (metadataSeen) markReady(false);
            else if (!readySent && !stopped) readyTimer = setTimer(() => markReady(true), deps.readyFallbackMs ?? READY_FALLBACK_MS);
          },
          onConversationMetadata: () => {
            metadataSeen = true;
            markReady(false);
          },
          onDisconnect: (details) => { stopMeter(); dispatch({ type: "disconnected", byUser: stopped || details.reason === "user" }); },
          onError: () => {
            stopMeter();
            if (!stopped) dispatch({ type: "fail", code: "connectFailed" });
          },
          onMessage: ({ message, role, source, event_id }) => {
            const text = message?.trim();
            if (!text) return;
            const fromUser = role === "user" || source === "user";
            ensureReady();
            if (fromUser && !stopped) meter?.question(text, event_id, now());
            dispatch(fromUser ? { type: "userFinal", text, at: now() } : { type: "agentText", text });
          },
          ...(meter ? { onAudio: () => { if (!stopped) meter.output(now()); } } : {}),
          onModeChange: ({ mode }) => {
            ensureReady();
            agentSpeaking = mode === "speaking";
            if (agentSpeaking && !stopped) meter?.speaking(now());
            bargeIn?.setAgentSpeaking(agentSpeaking);
            dispatch({ type: "mode", mode, at: now() });
          },
          onInterruption: () => {
            meter?.interrupt();
            ensureReady();
            const localBargeInAt = bargeIn?.engineInterrupted() ?? null;
            dispatch({ type: "interruption", at: now(), localBargeInAt });
          },
        });
      } catch (error) {
        throw error instanceof VoiceStartError ? error : new VoiceStartError("connectFailed");
      }
      // 연결 중에 종료를 눌렀다면 여기서 한 번만 닫는다(close()가 다시 닫지 않도록 session에 넣지 않음).
      if (stopped) await started.endSession().catch(() => undefined);
      else {
        session = started;
        attachBargeIn(started);
        if (meter && started.getInputVolume) {
          const getInputVolume = started.getInputVolume.bind(started);
          sampleTimer = setInterval(() => { if (session && !stopped) meter.input(getInputVolume(), now()); }, 25);
        }
      }
    } catch (error) {
      if (stopped) return;
      dispatch({ type: "fail", code: error instanceof VoiceStartError ? error.code : "connectFailed" });
    }
  })();

  async function close() {
    stopMeter();
    cancelReadyTimer();
    bargeIn?.dispose();
    bargeIn = null;
    abort.abort();
    await ready;
    if (bridgeRoom && deps.binding && deps.fetchImpl) {
      await deps.fetchImpl(appPath(TOKEN_ENDPOINT), { method: "DELETE", credentials: "same-origin", cache: "no-store",
        headers: { ...sessionHeaders(deps.binding), "Content-Type": "application/json" },
        body: JSON.stringify({ room: bridgeRoom }), signal: AbortSignal.timeout(2500) }).catch(() => undefined);
      bridgeRoom = undefined;
    }
    const current = session;
    session = null;
    if (current) await current.endSession().catch(() => undefined);
  }

  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      dispatch({ type: "endRequested" });
      await close();
      dispatch({ type: "disconnected", byUser: true });
    },
    async dispose() {
      if (stopped) return;
      stopped = true;
      silent = true;
      await close();
    },
  };
}
