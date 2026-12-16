import test from "node:test";
import assert from "node:assert/strict";
import { createBedrockAnswer, generateBedrockVoiceAnswer } from "../src/server/ai/bedrock-answer.ts";
import { hasVoiceStyleViolation, VOICE_STYLE_FALLBACK } from "../src/server/ai/voice-style.ts";
import { buildSejongAnswerPrompt, buildSejongPromptInput } from "../src/server/ai/prompt.ts";
import { loadSejongKnowledgeBase, selectReviewedFactsForQuestion } from "../src/server/content/sejong.ts";

const input = () => ({ transcript: [{ role: "user", content: "무엇 때문에 만드셨나요?" }], signal: new AbortController().signal });
const candidate = (draft) => async () => ({ text: JSON.stringify(draft), usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } });
const reported = "어떤 것을 만든 이유를 묻고 계신지 조금 더 알려 주실래요? 혹시 훈민정음을 말씀하시는 건가요? 그렇다면 '훈민정음'이라고 다시 적어 주세요. 그러면 제가 아는 범위에서 함께 이야기해 볼게요.";

test("reported clarification is blocked before voice publication with no raw text in logs", async () => {
  const logs = [];
  const answer = createBedrockAnswer({ candidate: candidate({ kind: "conversation", text: reported, factIds: [] }), log: (event) => logs.push(event) });
  const pieces = [];
  for await (const piece of answer(input())) pieces.push(piece);
  assert.deepEqual(pieces, [VOICE_STYLE_FALLBACK]);
  assert.equal(logs[0].status, "blocked");
  assert.equal(logs[0].reason, "VOICE_STYLE_VIOLATION");
  assert.doesNotMatch(JSON.stringify(logs), /주실래요|훈민정음|적어 주세요/);
});

for (const text of ["무엇이 궁금한가요?", "다시 말해 주세요.", "함께 알아볼게요", "그렇습니다!", "반갑네요…", "다시 적어 주겠니?", "질문을 써 보렴.", "질문을 입력해 줘.", "텍스트로 알려 주겠니?"]) {
  test(`voice guard rejects ${text}`, async () => {
    const result = await generateBedrockVoiceAnswer(input(), { candidate: candidate({ kind: "conversation", text, factIds: [] }) });
    assert.equal(result.serverStatus, "blocked");
    assert.equal(result.validationStatus, "failed");
    assert.equal(result.blockReason, "VOICE_STYLE_VIOLATION");
    assert.equal(result.answer.text, VOICE_STYLE_FALLBACK);
    assert.deepEqual(result.answer.factIds, []);
    assert.deepEqual(result.answer.sources, []);
  });
}

for (const text of ["무엇을 만든 이유가 궁금한지 말해 주겠니?", "반갑구나. 함께 이야기해 보자.", "필요한 것을 말해 주겠니?", "요즘 어떤 것이 궁금하니?", "글을 쓰는 데 쓰였단다."]) {
  test(`voice guard preserves ${text}`, async () => {
    assert.equal(hasVoiceStyleViolation(text), false);
    const result = await generateBedrockVoiceAnswer(input(), { candidate: candidate({ kind: "conversation", text, factIds: [] }) });
    assert.equal(result.serverStatus, "approved");
    assert.equal(result.answer.text, text);
  });
}

test("grounded style violations discard historical text and citations", async () => {
  const request = { ...input(), transcript: [{ role: "user", content: "훈민정음은 몇 글자야?" }] };
  const result = await generateBedrockVoiceAnswer(request, { candidate: candidate({ kind: "grounded", text: "훈민정음은 처음에 스물여덟 글자였습니다.", factIds: ["sejong_hunminjeongeum_28_letters"] }) });
  assert.equal(result.blockReason, "VOICE_STYLE_VIOLATION");
  assert.equal(result.answer.kind, "fallback");
  assert.deepEqual(result.answer.sources, []);
  assert.deepEqual(result.answer.factIds, []);
});

test("voice prompt applies informal clarification rules despite polite history", async () => {
  let prompt;
  await generateBedrockVoiceAnswer({ ...input(), transcript: [{ role: "agent", content: "다시 적어 주세요." }, ...input().transcript] }, { candidate: async (value) => {
    prompt = value;
    return candidate({ kind: "conversation", text: "무엇이 궁금한지 말해 주겠니?", factIds: [] })();
  } });
  assert.match(prompt, /되묻기·명확화에도 똑같이 적용/);
  assert.match(prompt, /지금은 음성 대화다/);
  assert.match(prompt, /적기·쓰기·입력·타이핑을 요청하지 말고/);
  assert.match(prompt, /사용자나 이전 답변의 존댓말을 따라 하지 않는다/);
  const knowledgeBase = await loadSejongKnowledgeBase();
  const request = { requestId: "text-style", text: "안녕" };
  const textPrompt = buildSejongAnswerPrompt(buildSejongPromptInput({ knowledgeBase, request, reviewedFacts: selectReviewedFactsForQuestion(knowledgeBase, request.text) }));
  assert.match(textPrompt, /따뜻한 반말/);
  assert.doesNotMatch(textPrompt, /지금은 음성 대화다/);
});

test("insufficient and invalid drafts keep their existing safe guidance and reasons", async () => {
  for (const [draft, reason] of [
    [{ kind: "insufficient", text: reported, factIds: [] }, "INSUFFICIENT_EVIDENCE"],
    [{ kind: "grounded", text: reported, factIds: ["unknown"] }, "VALIDATION_FAILED"],
  ]) {
    const result = await generateBedrockVoiceAnswer(input(), { candidate: candidate(draft) });
    assert.equal(result.blockReason, reason);
    assert.equal(hasVoiceStyleViolation(result.answer.text), false);
    assert.notEqual(result.answer.text, reported);
  }
});
