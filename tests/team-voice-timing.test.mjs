import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load-ts.mjs";

const { createTurnMeter } = loadTs("src/features/realtime-voice/turn-timing.ts");
const { registerVoiceRoom, ownsVoiceRoom } = loadTs("src/server/realtime-poc/timing-access.ts");

test("records mic, transcript, and first SDK output once for one question", () => {
  const reports = [];
  const meter = createTurnMeter(turn => reports.push(turn));
  meter.input(0.12, 170);
  meter.input(0.01, 190);
  meter.question("  질문  ", 20, 200);
  meter.speaking(800);
  meter.output(820);
  meter.output(860);
  meter.question("중복 이벤트", 20, 870);
  meter.question("뒤늦은 이벤트", 19, 880);
  assert.equal(reports.length, 3);
  assert.deepEqual(reports.at(-1), {
    number: 1, eventId: 20, occurrence: 1, question: "질문", finalAt: 200,
    micToFinalMs: 30, audioDataMs: 620, speakingMs: 600,
  });
});

test("does not assign overlapping audio to a new turn", () => {
  const reports = [];
  const meter = createTurnMeter(turn => reports.push(turn));
  meter.question("질문", 1, 100);
  meter.output(200);
  meter.question("질문", 4, 220);
  meter.output(230);
  assert.equal(reports.at(-1).occurrence, 2);
  assert.equal(reports.at(-1).audioDataMs, null);
});

test("binds a room from a provider token to only its issuing session and expires the grant", () => {
  const payload = Buffer.from(JSON.stringify({ video: { room: "room_agent_test_conv_Q12345" } })).toString("base64url");
  registerVoiceRoom("header." + payload + ".signature", "app-1", 100);
  assert.equal(ownsVoiceRoom("conv_Q12345", "app-1", 105), true);
  assert.equal(ownsVoiceRoom("conv_Q12345", "app-2", 105), false);
  assert.equal(ownsVoiceRoom("conv_Q12345", "app-1", 15 * 60_000 + 100), false);
});
