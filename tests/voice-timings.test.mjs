import test from "node:test";
import assert from "node:assert/strict";
import { createBedrockAnswer, generateBedrockVoiceAnswer } from "../src/server/ai/bedrock-answer.ts";
import { BedrockError } from "../src/server/ai/bedrock-request.ts";

const input = () => ({ transcript: [{ role: "user", content: "private-question" }], signal: new AbortController().signal });
const candidate = async () => ({ text: JSON.stringify({ kind: "conversation", text: "반갑구나.", factIds: [] }), usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
const clock = (...values) => () => { assert.ok(values.length, "unexpected clock read"); return values.shift(); };
const collect = async (generator) => { const pieces = []; for await (const piece of generator) pieces.push(piece); return pieces; };

test("one publication log contains per-request stage timings without dialogue", async () => {
  const logs = [];
  const answer = createBedrockAnswer({ candidate, now: clock(0, 1, 3.25, 5, 105, 106, 108, 110), log: (event) => logs.push(event) });
  assert.deepEqual(await collect(answer(input())), ["반갑구나."]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, "bedrock_publication");
  assert.match(logs[0].requestId, /^voice_/);
  assert.deepEqual(logs[0].timings, { retrievalMs: 2.25, bedrockMs: 100, validationMs: 2, totalMs: 110 });
  assert.doesNotMatch(JSON.stringify(logs), /private-question|반갑구나/);
});

for (const code of ["UNAVAILABLE", "UPSTREAM_TIMEOUT", "CANCELLED"]) {
  test(`${code} includes provider elapsed time and null validation`, async () => {
    const logs = [];
    const answer = createBedrockAnswer({ candidate: async () => { throw new BedrockError(code); }, now: clock(0, 1, 3, 5, 25, 26), log: (event) => logs.push(event) });
    const pieces = await collect(answer(input()));
    assert.equal(logs.length, 1);
    assert.equal(logs[0].reason, code);
    assert.deepEqual(logs[0].timings, { retrievalMs: 2, bedrockMs: 20, validationMs: null, totalMs: 26 });
    if (code === "CANCELLED") assert.deepEqual(pieces, []);
  });
}

for (const mode of ["cancelled", "invalid"]) {
  test(`${mode} before retrieval leaves skipped stages null`, async () => {
    const request = input();
    if (mode === "invalid") request.transcript = [];
    else { const controller = new AbortController(); controller.abort(); request.signal = controller.signal; }
    const result = await generateBedrockVoiceAnswer(request, { candidate: async () => assert.fail("no provider call"), now: clock(0, 0.5) });
    assert.deepEqual(result.timings, { retrievalMs: null, bedrockMs: null, validationMs: null, totalMs: 0.5 });
  });
}

test("malformed model output records validation and safe fallback", async () => {
  const result = await generateBedrockVoiceAnswer(input(), { candidate: async () => ({ text: "SECRET invalid JSON", usage: null }), now: clock(0, 1, 2, 3, 5, 6, 9, 10) });
  assert.equal(result.blockReason, "VALIDATION_FAILED");
  assert.deepEqual(result.timings, { retrievalMs: 1, bedrockMs: 2, validationMs: 3, totalMs: 10 });
  assert.doesNotMatch(result.answer.text, /SECRET/);
});

test("concurrent requests keep independent timing state and request IDs", async () => {
  const [a, b] = await Promise.all([
    generateBedrockVoiceAnswer(input(), { candidate, now: clock(0, 1, 2, 3, 4, 5, 6, 7) }),
    generateBedrockVoiceAnswer(input(), { candidate, now: clock(10, 12, 14, 16, 18, 20, 22, 24) }),
  ]);
  assert.notEqual(a.requestId, b.requestId);
  assert.deepEqual(a.timings, { retrievalMs: 1, bedrockMs: 1, validationMs: 1, totalMs: 7 });
  assert.deepEqual(b.timings, { retrievalMs: 2, bedrockMs: 2, validationMs: 2, totalMs: 14 });
});

test("a failing logger does not suppress the answer", async () => {
  const answer = createBedrockAnswer({ candidate, log: () => { throw new Error("logger unavailable"); } });
  assert.deepEqual(await collect(answer(input())), ["반갑구나."]);
});
