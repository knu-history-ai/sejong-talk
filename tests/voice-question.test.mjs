import test from "node:test";
import assert from "node:assert/strict";
import { loadSejongKnowledgeBase, selectReviewedFactsForQuestion } from "../src/server/content/sejong.ts";
import { generateBedrockVoiceAnswer } from "../src/server/ai/bedrock-answer.ts";
import { needsHunminClarification, HUNMIN_CLARIFICATION } from "../src/server/ai/voice-question.ts";

const input = (content) => ({ transcript: [{ role: "user", content }], signal: new AbortController().signal });
const candidate = (draft) => async () => ({ text: JSON.stringify(draft), usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } });

test("truncated prefix and duplicate question retain the same approved Hunmin facts", async () => {
  const kb = await loadSejongKnowledgeBase();
  const ids = (text) => selectReviewedFactsForQuestion(kb, text).map((fact) => fact.id);
  const clean = ids("훈민정음을 언제 만드셨나요?");
  assert.ok(clean.includes("sejong_hunminjeongeum_purpose"));
  assert.ok(clean.includes("sejong_hunminjeongeum_28_letters"));
  for (const text of ["...음을 언제 만드셨나요? 훈민정음을 언제 만드셨나요?", "훈민정음을 언제 만드셨나요? 훈민정음을 언제 만드셨나요?"]) {
    assert.deepEqual(ids(text), clean);
    assert.equal(needsHunminClarification(text), false);
  }
  for (const id of ["sejong_hunminjeongeum_creation_year", "sejong_hunminjeongeum_promulgation_year"]) {
    assert.equal(kb.facts.find((fact) => fact.id === id).reviewStatus, "approved");
  }
  assert.ok(clean.includes("sejong_hunminjeongeum_creation_year"));
  assert.ok(!clean.includes("sejong_hunminjeongeum_promulgation_year"));
});

for (const text of ["국민정은은 언제 만드셨나요?", "고민 경험은 언제 만드셨나요? 고민 경험은 언제 만드셨나요?", "현민정음을 만드신 이유가 무엇인가요?"]) {
  test(`uncertain recognition asks for confirmation without a model call: ${text}`, async () => {
    const result = await generateBedrockVoiceAnswer(input(text), { candidate: async () => assert.fail("ambiguous topic must not trigger historical generation") });
    assert.equal(result.serverStatus, "approved");
    assert.equal(result.answer.kind, "conversation");
    assert.equal(result.answer.text, HUNMIN_CLARIFICATION);
    assert.deepEqual(result.answer.factIds, []);
    assert.deepEqual(result.answer.sources, []);
    assert.equal(result.usage, null);
  });
}

test("clear topic after a mistaken fragment reaches generation with original text and approved evidence", async () => {
  const text = "국민정은... 훈민정음을 왜 만드셨나요?";
  const result = await generateBedrockVoiceAnswer(input(text), { candidate: async (prompt) => {
    assert.ok(prompt.includes(text));
    assert.match(prompt, /sejong_hunminjeongeum_purpose/);
    assert.match(prompt, /같은 질문의 반복만으로 자료 부족/);
    assert.doesNotMatch(prompt, /sejong_hunminjeongeum_creation_year/);
    return candidate({ kind: "grounded", text: "백성들이 뜻을 쉽게 글로 적도록 만들었단다.", factIds: ["sejong_hunminjeongeum_purpose"] })();
  } });
  assert.equal(result.serverStatus, "approved");
  assert.equal(result.answer.sources.length, 1);
});

test("missing approved date evidence gets specific guidance, never a guessed date", async () => {
  const result = await generateBedrockVoiceAnswer(input("...음을 언제 만드셨나요? 훈민정음을 언제 만드셨나요?"), { candidate: candidate({ kind: "insufficient", text: "raw model text", factIds: [] }) });
  assert.equal(result.blockReason, "INSUFFICIENT_EVIDENCE");
  assert.match(result.answer.text, /훈민정음의 시기/);
  assert.doesNotMatch(result.answer.text, /1443|1446|raw model text|다른 질문/);
  assert.deepEqual(result.answer.sources, []);
});

test("unreviewed date citation remains blocked as validation failure", async () => {
  const result = await generateBedrockVoiceAnswer(input("치평요람은 언제 완성됐나요?"), { candidate: candidate({ kind: "grounded", text: "1443년에 만들었단다.", factIds: ["sejong_date_chipyeongyoram_completion_month"] }) });
  assert.equal(result.blockReason, "VALIDATION_FAILED");
  assert.doesNotMatch(result.answer.text, /1443/);
});

test("unrelated questions and known names are not silently corrected", () => {
  for (const text of ["내 고민 경험을 들어 줄래?", "국민정은은 누구야?", "훈민정음은 언제 만들었니?", "한글은 왜 만들었니?", "측우기는 언제 만들었니?"]) {
    assert.equal(needsHunminClarification(text), false, text);
  }
});

test("cancelled ambiguous question stays cancelled", async () => {
  const controller = new AbortController(); controller.abort();
  const result = await generateBedrockVoiceAnswer({ ...input("국민정은은 언제 만드셨나요?"), signal: controller.signal }, { candidate: async () => assert.fail("cancelled") });
  assert.equal(result.serverStatus, "cancelled");
  assert.equal(result.answer, null);
});
