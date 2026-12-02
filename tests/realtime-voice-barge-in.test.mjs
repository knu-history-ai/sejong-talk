import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load-ts.mjs";

const { createLocalBargeIn, readLocalBargeInOptions, DEFAULT_LOCAL_BARGE_IN } = loadTs("src/features/realtime-voice/local-barge-in.ts");
const { voiceReducer, initialVoiceState, isTruncatedTranscript } = loadTs("src/features/realtime-voice/voice-state.ts");
const { startSpeechEngineVoice } = loadTs("src/features/realtime-voice/speech-engine-client.ts");

const STEP = DEFAULT_LOCAL_BARGE_IN.intervalMs;

/** 가짜 시계와 interval로 로컬 끼어들기 감지를 한 칸씩 돌린다. */
function detector(config) {
  let clock = 0;
  let level = 0;
  let loop = null;
  const volumes = [];
  const ducks = [];
  const restores = [];
  const b = createLocalBargeIn({
    getInputVolume: () => level,
    setVolume: (v) => volumes.push(v),
    now: () => clock,
    setIntervalFn: (fn) => { loop = fn; return fn; },
    clearIntervalFn: () => { loop = null; },
    onDuck: (at) => ducks.push(at),
    onRestore: (at, reason) => restores.push(reason),
    config,
  });
  const run = (ms, nextLevel = level) => {
    level = nextLevel;
    for (let t = 0; t < ms; t += STEP) {
      clock += STEP;
      loop?.();
    }
  };
  return { b, run, volumes, ducks, restores, get looping() { return loop !== null; } };
}

test("local barge-in: only listens while the agent speaks and ducks after sustained speech", () => {
  const d = detector();
  d.run(500, 0.9);
  assert.equal(d.looping, false, "no microphone polling while listening");
  assert.equal(d.ducks.length, 0);

  d.b.setAgentSpeaking(true);
  d.run(100, 0.9);
  assert.equal(d.ducks.length, 0, "shorter than onsetMs is ignored (cough, knock)");
  d.run(100, 0.9);
  assert.equal(d.ducks.length, 1);
  assert.deepEqual(d.volumes, [0], "agent audio is muted immediately");
  assert.equal(d.b.ducked, true);
});

test("local barge-in: a short burst resets the onset counter", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(100, 0.9);
  d.run(50, 0);
  d.run(100, 0.9);
  assert.equal(d.ducks.length, 0);
});

test("local barge-in: steady echo raises the threshold so the agent's own voice does not trigger it", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(3000, 0.2); // 스피커 에코가 계속 들어오는 상태
  d.run(1000, 0.3); // 에코보다 조금 큰 소리
  assert.equal(d.ducks.length, 0);
  d.run(200, 0.5); // 사용자가 말함
  assert.equal(d.ducks.length, 1);
});

const VERIFY_MS = DEFAULT_LOCAL_BARGE_IN.verifySettleMs + DEFAULT_LOCAL_BARGE_IN.verifyWindowMs;

test("local barge-in: if the microphone goes quiet once the answer is muted, it was echo: restore early and learn it", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.9);
  assert.equal(d.ducks.length, 1);
  d.run(VERIFY_MS - STEP, 0);
  assert.equal(d.b.ducked, true, "still checking");
  d.run(STEP, 0);
  assert.ok(VERIFY_MS < DEFAULT_LOCAL_BARGE_IN.holdMs);
  assert.deepEqual(d.volumes, [0, 1], "restored without waiting for holdMs");
  assert.deepEqual(d.restores, ["falseAlarm"]);
  assert.equal(d.b.ducked, false);
  d.run(200, 0.9);
  assert.equal(d.ducks.length, 1, "the same level that caused the false alarm is now treated as echo");
  d.run(1000, 0); // 조용해지면 배운 에코 크기가 다시 내려간다
  d.run(200, 0.9);
  assert.equal(d.ducks.length, 2, "it can detect again after a false alarm once the echo level settles");
});

test("local barge-in: speaker echo that caused a false alarm does not mute the answer again (review #123-1)", () => {
  // 답변 소리가 켜져 있으면 에코 0.30이 마이크로 들어오고, 꺼지면 0이 된다. 사용자는 말하지 않는다.
  let clock = 0;
  let volume = 1;
  let loop = null;
  const ducks = [];
  const restores = [];
  const user = { level: 0 };
  const b = createLocalBargeIn({
    getInputVolume: () => Math.max(volume > 0 ? 0.3 : 0, user.level),
    setVolume: (v) => { volume = v; },
    now: () => clock,
    setIntervalFn: (fn) => { loop = fn; return fn; },
    clearIntervalFn: () => { loop = null; },
    onDuck: (at) => ducks.push(at),
    onRestore: (_at, reason) => restores.push(reason),
  });
  const advance = (ms) => { for (let t = 0; t < ms; t += STEP) { clock += STEP; loop?.(); } };
  b.setAgentSpeaking(true);
  advance(10_000);
  assert.equal(ducks.length, 1, "only the first echo is mistaken for speech");
  assert.deepEqual(restores, ["falseAlarm"]);
  assert.equal(volume, 1, "answer stays audible after the false alarm");

  // 다음 답변에서도 배운 에코로는 다시 줄이지 않는다.
  b.setAgentSpeaking(false);
  b.setAgentSpeaking(true);
  advance(5_000);
  assert.equal(ducks.length, 1);

  // 에코보다 충분히 큰 실제 사용자 말은 여전히 감지한다.
  user.level = 0.6;
  advance(DEFAULT_LOCAL_BARGE_IN.onsetMs);
  assert.equal(ducks.length, 2);
  assert.equal(volume, 0);
});

test("local barge-in: a voice that continues while muted is not learned as echo even if the engine is late", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.6);
  d.run(VERIFY_MS, 0.6); // 답변 소리를 껐는데도 마이크가 크다: 사용자 목소리
  assert.equal(d.b.ducked, true, "keeps the answer muted while waiting for the engine");
  d.run(DEFAULT_LOCAL_BARGE_IN.holdMs - VERIFY_MS, 0.6);
  assert.deepEqual(d.restores, ["noEngineSignal"]);
  assert.deepEqual(d.volumes, [0, 1]);
  d.run(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.6);
  assert.equal(d.ducks.length, 2, "the same voice is still detected right away");
});

test("local barge-in: echo that muting cannot silence is learned after two misses in a row", () => {
  // 출력이 늦은 블루투스, 음량을 바꿀 수 없는 브라우저: 소리를 꺼도 에코 0.30이 계속 들어온다.
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(10_000, 0.3);
  assert.deepEqual(d.restores, ["noEngineSignal", "noEngineSignal"]);
  assert.equal(d.ducks.length, 2, "stops muting after the second miss");
  assert.equal(d.volumes.at(-1), 1);
});

test("local barge-in: an engine signal resets the miss count", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.6);
  d.run(DEFAULT_LOCAL_BARGE_IN.holdMs, 0.6); // 1번째: 엔진 신호 없음
  d.run(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.6);
  d.b.engineInterrupted(); // 2번째: 엔진 신호 옴
  d.b.setAgentSpeaking(false);
  d.b.setAgentSpeaking(true);
  d.run(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.6);
  d.run(DEFAULT_LOCAL_BARGE_IN.holdMs, 0.6); // 3번째: 엔진 신호 없음, 연속 1번뿐
  d.run(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.6);
  assert.equal(d.ducks.length, 4, "the user's voice is still not learned as echo");
});

test("local barge-in: the engine signal can still arrive after the voice check", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.6);
  d.run(VERIFY_MS + 200, 0.6);
  assert.equal(d.b.engineInterrupted(), d.ducks[0]);
  d.run(DEFAULT_LOCAL_BARGE_IN.holdMs, 0);
  assert.deepEqual(d.restores, [], "confirmed duck is kept");
});

test("local barge-in: engineInterrupted returns the paired duck time only once", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  assert.equal(d.b.engineInterrupted(), null, "no local duck");
  d.run(200, 0.9);
  const duckedAt = d.ducks[0];
  assert.equal(d.b.engineInterrupted(), duckedAt);
  assert.equal(d.b.engineInterrupted(), null, "already paired");
});

test("local barge-in: engine interruption confirms the duck until the agent stops speaking", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(200, 0.9);
  d.b.engineInterrupted();
  d.run(DEFAULT_LOCAL_BARGE_IN.holdMs + 500, 0);
  assert.deepEqual(d.restores, [], "confirmed duck is not a false alarm");
  d.b.setAgentSpeaking(false);
  assert.deepEqual(d.restores, ["agentStopped"]);
  assert.deepEqual(d.volumes, [0, 1]);
  assert.equal(d.looping, false, "polling stops when listening");
});

test("local barge-in: confirmed duck is restored if the engine never switches back to listening", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(200, 0.9);
  d.b.engineInterrupted();
  d.run(DEFAULT_LOCAL_BARGE_IN.confirmedMaxMs, 0);
  assert.deepEqual(d.restores, ["confirmedTimeout"]);
  assert.deepEqual(d.volumes, [0, 1]);
});

test("local barge-in: engine interruption without a local duck changes nothing", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.b.engineInterrupted();
  d.run(DEFAULT_LOCAL_BARGE_IN.holdMs, 0);
  assert.deepEqual(d.volumes, []);
  assert.deepEqual(d.restores, []);
});

test("local barge-in: a new answer restores a leftover duck; dispose restores and stops", () => {
  const d = detector();
  d.b.setAgentSpeaking(true);
  d.run(200, 0.9);
  d.b.engineInterrupted();
  d.b.setAgentSpeaking(true); // 같은 상태면 무시
  assert.equal(d.b.ducked, true);
  d.b.dispose();
  assert.deepEqual(d.restores, ["disposed"]);
  assert.deepEqual(d.volumes, [0, 1]);
  assert.equal(d.looping, false);
});

test("local barge-in: SDK errors while reading or setting volume never break the conversation", () => {
  const b = createLocalBargeIn({
    getInputVolume: () => { throw new Error("analyser gone"); },
    setVolume: () => { throw new Error("no output"); },
    now: () => 0,
    setIntervalFn: (fn) => fn,
    clearIntervalFn: () => {},
    onDuck: () => {},
    onRestore: () => {},
  });
  b.setAgentSpeaking(true);
  assert.doesNotThrow(() => b.dispose());
  const nan = detector();
  nan.b.setAgentSpeaking(true);
  nan.run(500, Number.NaN);
  assert.equal(nan.ducks.length, 0, "NaN level is treated as silence");
});

test("local barge-in options come from the test page address", () => {
  assert.deepEqual(readLocalBargeInOptions(""), { enabled: true, config: {} });
  assert.deepEqual(readLocalBargeInOptions(undefined), { enabled: true, config: {} });
  assert.equal(readLocalBargeInOptions("?bargein=off").enabled, false);
  assert.deepEqual(readLocalBargeInOptions("?bargeinLevel=0.3").config, { minLevel: 0.3 });
  assert.deepEqual(readLocalBargeInOptions("?bargeinSettle=600").config, { verifySettleMs: 600 });
  assert.deepEqual(readLocalBargeInOptions("?bargeinSettle=0").config, { verifySettleMs: 0 });
  for (const bad of ["?bargeinLevel=abc", "?bargeinLevel=0", "?bargeinLevel=1.5", "?bargeinSettle=-1", "?bargeinSettle=1.5", "?bargeinSettle=1300", "?bargeinSettle=abc"]) {
    assert.deepEqual(readLocalBargeInOptions(bad).config, {}, bad);
  }
});

const run = (events, from = initialVoiceState) => events.reduce(voiceReducer, from);
const speaking = run([
  { type: "start", at: 0 },
  { type: "micGranted" },
  { type: "connected", conversationId: "c", at: 10 },
  { type: "ready", at: 20, fallback: false },
  { type: "userFinal", text: "질문", at: 100 },
  { type: "mode", mode: "speaking", at: 300 },
]);

test("reducer: local duck is counted only while speaking and measures the delay to the engine signal", () => {
  assert.equal(run([{ type: "localBargeIn", at: 1 }]).localBargeIns, 0, "ignored when idle");
  const s = run([{ type: "localBargeIn", at: 1000 }, { type: "interruption", at: 1350, localBargeInAt: 1000 }], speaking);
  assert.equal(s.localBargeIns, 1);
  assert.equal(s.interruptions, 1);
  assert.equal(s.phase, "listening");
  assert.equal(s.timing.lastBargeInDelayMs, 350);
  assert.equal(s.timing.lastLocalBargeInAt, null);
  const engineOnly = run([{ type: "interruption", at: 1350 }], speaking);
  assert.equal(engineOnly.timing.lastBargeInDelayMs, null, "no local duck, no delay");
});

test("reducer: a local duck from an earlier answer is not paired with a later engine signal (review #123-2)", () => {
  // 첫 답변에서 감지 → 엔진 신호 없이 답변 끝 → 다음 질문·답변 → 감지 없이 엔진 신호만
  const s = run([
    { type: "localBargeIn", at: 1000 },
    { type: "mode", mode: "listening", at: 1500 },
    { type: "userFinal", text: "다음 질문", at: 4000 },
    { type: "mode", mode: "speaking", at: 5000 },
    { type: "interruption", at: 6100 },
  ], speaking);
  assert.equal(s.timing.lastBargeInDelayMs, null, "no local duck in this answer, no delay");
  assert.equal(s.timing.lastLocalBargeInAt, null);
  const ended = run([{ type: "localBargeIn", at: 1000 }, { type: "mode", mode: "listening", at: 1500 }], speaking);
  assert.equal(ended.timing.lastLocalBargeInAt, null, "answer ended without an engine signal clears the pending duck");
});

test("reducer: false alarms are counted and clear the pending local duck", () => {
  const s = run([{ type: "localBargeIn", at: 1000 }, { type: "localBargeInFalse", at: 2500 }], speaking);
  assert.equal(s.falseLocalBargeIns, 1);
  assert.equal(s.timing.lastLocalBargeInAt, null);
  assert.equal(s.phase, "speaking");
});

test("reducer: transcripts the engine started mid-sentence are counted", () => {
  assert.equal(isTruncatedTranscript("...음을 언제 만드셨나요?"), true);
  assert.equal(isTruncatedTranscript(" …창조하신 이유가 궁금해요."), true);
  assert.equal(isTruncatedTranscript("훈민정음은 왜 만드셨나요?"), false);
  const s = run([
    { type: "mode", mode: "listening", at: 400 },
    { type: "userFinal", text: "...음을 언제 만드셨나요?", at: 500 },
  ], speaking);
  assert.equal(s.truncatedUserTurns, 1);
});

function sessionHarness(localBargeIn) {
  const events = [];
  const volumes = [];
  let callbacks = null;
  let loop = null;
  let level = 0;
  let clock = 0;
  const deps = {
    isSecureContext: true,
    getUserMedia: async () => ({ getTracks: () => [] }),
    fetchImpl: async () => Response.json({ token: "tok" }),
    now: () => clock,
    setIntervalFn: (fn) => { loop = fn; return fn; },
    clearIntervalFn: () => { loop = null; },
    localBargeIn,
    startSession: async (options) => {
      callbacks = options;
      return {
        endSession: async () => options.onDisconnect?.({ reason: "user" }),
        getInputVolume: () => level,
        setVolume: ({ volume }) => volumes.push(volume),
      };
    },
  };
  const advance = (ms, nextLevel) => {
    level = nextLevel;
    for (let t = 0; t < ms; t += STEP) { clock += STEP; loop?.(); }
  };
  const state = () => events.reduce(voiceReducer, initialVoiceState);
  return { events, volumes, deps, advance, state, get callbacks() { return callbacks; }, get looping() { return loop !== null; } };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("session: local barge-in mutes the answer before the engine signal and the state records it", async () => {
  const h = sessionHarness({ enabled: true });
  const c = startSpeechEngineVoice((e) => h.events.push(e), h.deps);
  await tick(); await tick();
  h.callbacks.onConnect({ conversationId: "c" });
  h.callbacks.onConversationMetadata({});
  h.callbacks.onMessage({ role: "user", message: "훈민정음은 왜 만드셨나요?" });
  h.callbacks.onModeChange({ mode: "speaking" });
  h.advance(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.9); // 말이 onsetMs만큼 이어진 순간 줄인다
  assert.deepEqual(h.volumes, [0]);
  assert.equal(h.state().localBargeIns, 1);
  h.advance(300, 0.9);
  h.callbacks.onInterruption({ event_id: 2 });
  assert.equal(h.state().phase, "listening");
  assert.equal(h.state().timing.lastBargeInDelayMs, 300);
  h.callbacks.onModeChange({ mode: "listening" });
  assert.deepEqual(h.volumes, [0, 1], "volume restored once the engine listens");
  await c.stop();
  assert.equal(h.looping, false, "polling stopped after the conversation ends");
});

test("session: a duck in the previous answer does not leak into the next answer's delay (review #123-2)", async () => {
  const h = sessionHarness({ enabled: true });
  const c = startSpeechEngineVoice((e) => h.events.push(e), h.deps);
  await tick(); await tick();
  h.callbacks.onConnect({ conversationId: "c" });
  h.callbacks.onConversationMetadata({});
  h.callbacks.onMessage({ role: "user", message: "첫 질문" });
  h.callbacks.onModeChange({ mode: "speaking" });
  h.advance(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.9); // 첫 답변에서 브라우저 감지
  assert.equal(h.state().localBargeIns, 1);
  h.callbacks.onModeChange({ mode: "listening" }); // 엔진 신호 없이 첫 답변 끝
  h.advance(5000, 0);
  h.callbacks.onMessage({ role: "user", message: "두 번째 질문" });
  h.callbacks.onModeChange({ mode: "speaking" });
  h.advance(100, 0);
  h.callbacks.onInterruption({ event_id: 3 }); // 브라우저 감지 없이 엔진 신호만
  assert.equal(h.state().interruptions, 1);
  assert.equal(h.state().timing.lastBargeInDelayMs, null);
  await c.stop();
});

test("session: a voice duck without an engine signal is counted as a false local barge-in", async () => {
  const h = sessionHarness({ enabled: true });
  const c = startSpeechEngineVoice((e) => h.events.push(e), h.deps);
  await tick(); await tick();
  h.callbacks.onConnect({ conversationId: "c" });
  h.callbacks.onConversationMetadata({});
  h.callbacks.onMessage({ role: "user", message: "질문" });
  h.callbacks.onModeChange({ mode: "speaking" });
  h.advance(DEFAULT_LOCAL_BARGE_IN.onsetMs, 0.9);
  h.advance(DEFAULT_LOCAL_BARGE_IN.holdMs, 0.9); // 마이크가 계속 크지만 엔진 신호가 없음
  assert.deepEqual(h.volumes, [0, 1]);
  assert.equal(h.state().falseLocalBargeIns, 1);
  assert.equal(h.state().phase, "speaking", "the screen phase is still driven by the engine");
  await c.stop();
});

test("session: ?bargein=off keeps the previous behaviour (no volume changes)", async () => {
  const h = sessionHarness({ enabled: false });
  startSpeechEngineVoice((e) => h.events.push(e), h.deps);
  await tick(); await tick();
  h.callbacks.onConnect({ conversationId: "c" });
  h.callbacks.onModeChange({ mode: "speaking" });
  h.advance(500, 0.9);
  assert.deepEqual(h.volumes, []);
  assert.equal(h.looping, false);
});
