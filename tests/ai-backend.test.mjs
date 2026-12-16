import test from "node:test";
import assert from "node:assert/strict";
import { mockMeteredCall } from "./helpers/usage-meter.mjs";

import {
  parseAnswerDraftFromText,
  validateAnswerDraft,
} from "../src/server/ai/answer.ts";
import {
  extractGeminiText,
  readGeminiConfig,
  requestGeminiCandidate,
  GeminiRequestError,
} from "../src/server/ai/gemini-request.ts";
import {
  buildSejongAnswerPrompt,
  buildSejongPromptInput,
} from "../src/server/ai/prompt.ts";
import {
  buildSejongTurnFingerprint,
  runCoordinatedSejongTurn,
} from "../src/server/ai/turn-runner.ts";
import {
  loadSejongKnowledgeBase,
  selectReviewedFactsForQuestion,
} from "../src/server/content/sejong.ts";
import { RequestCoordinator } from "../src/server/requests/index.ts";

function approvedTurn(requestId) {
  return {
    requestId, operation: "turn", status: "approved",
    answer: {
      answerId: `answer_${requestId}`, kind: "conversation", text: "반갑구나.",
      factIds: [], sources: [], personaVersion: "sejong-persona-v1",
      contentVersion: "sejong-content-v1",
    },
  };
}

for (const scenario of ["cancel", "timeout", "parent-abort"]) {
  test(`late approved answer is never stored after ${scenario}`, async () => {
    const coordinator = new RequestCoordinator();
    const parent = new AbortController();
    const requestId = `late_${scenario}`;
    let release;
    let started;
    const generationStarted = new Promise((resolve) => { started = resolve; });
    let saved = 0;
    const running = runCoordinatedSejongTurn({
      coordinator, request: { requestId, text: "안녕" }, signal: parent.signal,
      timeoutMs: scenario === "timeout" ? 10 : 1000,
      generateTurn: () => new Promise((resolve) => { release = resolve; started(); }),
      onApprovedTurn: () => { saved += 1; },
    });
    await generationStarted;
    if (scenario === "cancel") coordinator.cancel(requestId);
    if (scenario === "parent-abort") parent.abort();
    if (scenario === "timeout") await new Promise((resolve) => setTimeout(resolve, 30));
    // The provider deliberately ignores abort and still returns an approved answer.
    release(approvedTurn(requestId));
    const result = await running;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(saved, 0);
    assert.equal(result.status, scenario === "timeout" ? "failed" : "cancelled");
    if (scenario === "timeout") assert.equal(result.code, "UPSTREAM_TIMEOUT");
    assert.equal(coordinator.get(requestId).status, result.status);
  });
}

test("cancellation during the asynchronous session check prevents storing an answer", async () => {
  const coordinator = new RequestCoordinator();
  let checks = 0;
  let saved = 0;
  const result = await runCoordinatedSejongTurn({
    coordinator, request: { requestId: "cancel_at_save", text: "안녕" },
    isSessionActive: async () => {
      if (++checks === 3) coordinator.cancel("cancel_at_save");
      return true;
    },
    generateTurn: async () => approvedTurn("cancel_at_save"),
    onApprovedTurn: () => { saved += 1; },
  });
  assert.equal(result.status, "cancelled");
  assert.equal(saved, 0);
});

test("reviewed facts match common Korean particles and alternate names", async () => {
  const knowledgeBase = await loadSejongKnowledgeBase();
  for (const [question, expectedId] of [
    ["한글은 왜 만들었어요?", "sejong_hunminjeongeum_purpose"],
    ["훈민정음이 만들어진 이유가 뭐예요?", "sejong_hunminjeongeum_purpose"],
    ["집현전이 뭐예요?", "sejong_jiphyeonjeon_learning"],
    ["집현전에서는 뭘 했어요?", "sejong_jiphyeonjeon_learning"],
  ]) {
    assert.ok(selectReviewedFactsForQuestion(knowledgeBase, question)
      .some((fact) => fact.id === expectedId), question);
  }
  assert.deepEqual(selectReviewedFactsForQuestion(knowledgeBase, "커피 취향은 어때요?"), []);
  assert.deepEqual(selectReviewedFactsForQuestion(knowledgeBase, "집현전기라는 가전제품 알려줘"), []);
});

test("Hunminjeongeum timing questions select the matching date card", async () => {
  const knowledgeBase = await loadSejongKnowledgeBase();
  const creation = "sejong_hunminjeongeum_creation_year";
  const promulgation = "sejong_hunminjeongeum_promulgation_year";
  for (const [question, expectedId, otherId] of [
    ["훈민정음을 언제 만들었나요?", creation, promulgation],
    ["한글은 언제 만들었어요?", creation, promulgation],
    ["한글을 만든 해를 알려 주세요.", creation, promulgation],
    ["한글은 어느 달에 만들었나요?", creation, promulgation],
    ["훈민정음을 지으신 해가 몇 년인가요?", creation, promulgation],
    ["한글은 언제 만들어졌다고 알려졌나요?", creation, promulgation],
    ["한글은 언제 만들었는지 알려주셨으면 좋겠어요.", creation, promulgation],
    ["훈민정음을 정확히 12월 30일에 만든 것이 맞나요?", creation, promulgation],
    ["훈민정음 창제 기록이 실린 기사의 표제 날짜는 언제인가요?", creation, promulgation],
    ["훈민정음을 언제 반포했나요?", promulgation, creation],
    ["한글은 몇 년에 반포됐나요?", promulgation, creation],
    ["훈민정음은 몇 해에 반포했나요?", promulgation, creation],
    ["한글은 언제 세상에 공개됐나요?", promulgation, creation],
    ["훈민정음 창제 시점을 알려 주세요.", creation, promulgation],
    ["훈민정음의 반포 시점을 알려 주세요.", promulgation, creation],
  ]) {
    const selected = selectReviewedFactsForQuestion(knowledgeBase, question);
    assert.equal(selected[0]?.id, expectedId, question);
    assert.ok(selected.every((fact) => fact.id !== otherId), question);
  }
  for (const question of [
    "훈민정음은 언제 창제하고 언제 반포했나요?",
    "한글 만들고 바로 사람들한테 알려줬어요?",
    "훈민정음은 반포까지 얼마나 걸렸나요?",
    "훈민정음 창제 시점과 반포 시점을 각각 알려 주세요.",
  ]) {
    const both = selectReviewedFactsForQuestion(knowledgeBase, question);
    assert.deepEqual(new Set(both.slice(0, 2).map((fact) => fact.id)), new Set([creation, promulgation]), question);
  }
  for (const question of ["훈민정음을 왜 만들었나요?", "훈민정음을 1443년에 왜 만들었나요?", "훈민정음을 1443년도에 왜 만들었나요?"]) {
    const purpose = selectReviewedFactsForQuestion(knowledgeBase, question);
    assert.equal(purpose[0]?.id, "sejong_hunminjeongeum_purpose", question);
    assert.ok(purpose.every((fact) => ![creation, promulgation].includes(fact.id)), question);
  }
});

test("a short timing follow-up uses the previous topic without overriding a new one", async () => {
  const knowledgeBase = await loadSejongKnowledgeBase();
  const previous = "훈민정음은 언제 창제했나요?";
  const promulgation = "sejong_hunminjeongeum_promulgation_year";
  const selectIds = (question, ...context) => selectReviewedFactsForQuestion(knowledgeBase, question, undefined, context)
    .map((fact) => fact.id);

  for (const question of [
    "그럼 반포는 언제 했나요?",
    "그러면, 반포는요?",
    "언제 반포했나요?",
    "그럼 몇 년에 반포했나요?",
    "그럼 반포한 해는 언제인가요?",
  ]) {
    assert.deepEqual(selectIds(question, previous), [promulgation], question);
    assert.deepEqual(selectIds(question), [], question);
    assert.deepEqual(selectIds(question, "측우기는 언제 만들었나요?"), [], question);
  }
  assert.deepEqual(selectIds("그럼 반포는요?", previous, "창제는 어느 달인가요?"), [promulgation]);
  assert.deepEqual(selectIds("그럼 반포는요?", "훈민정음은 1443년에 만들었나요?"), [promulgation]);
  for (const otherContext of [
    "훈민정음을 1443년에 왜 만들었나요?",
    "훈민정음은 1443년에 누구를 위해 만들었나요?",
    "훈민정음과 달리 경국대전은 1485년에 완성됐나요?",
  ]) {
    assert.deepEqual(selectIds("그럼 반포는요?", otherContext), [], otherContext);
  }
  assert.deepEqual(selectIds("언제 반포했나요?", previous, "측우기는 언제 만들었나요?"), []);
  assert.deepEqual(selectIds("그럼 반포는 언제 했나요?", previous, "훈민정음 말고 경국대전은 언제 완성됐나요?"), []);
  assert.ok(!selectIds("훈민정음이 아니라 경국대전은 언제 반포했나요?", previous).includes(promulgation));
  for (const question of [
    "그럼 측우기는 언제 만들었나요?",
    "반포역은 언제 문을 열었나요?",
    "반포한 법령은 언제 폐지됐나요?",
    "그럼 반포는 경국대전의 경우 언제였나요?",
    "반포는 왜 했나요?",
  ]) {
    assert.ok(!selectIds(question, previous).includes(promulgation), question);
  }
});

test("Sejong prompt input separates character, recent turns, and approved facts", async () => {
  const knowledgeBase = await loadSejongKnowledgeBase();
  const request = {
    requestId: "turn_test_01",
    text: "훈민정음은 처음에 몇 글자였어요?",
  };
  const reviewedFacts = selectReviewedFactsForQuestion(
    knowledgeBase,
    request.text,
  );
  const promptInput = buildSejongPromptInput({
    knowledgeBase,
    request,
    reviewedFacts,
    recentConversation: [
      {
        question: "왜 만들었어요?",
        answer: {
          kind: "grounded",
          text: "백성들이 쉽게 글을 쓰도록 만들었단다.",
          factIds: ["sejong_hunminjeongeum_purpose"],
        },
      },
    ],
  });
  const prompt = buildSejongAnswerPrompt(promptInput);

  assert.equal(promptInput.character.id, "sejong");
  assert.ok(promptInput.reviewedFacts.length > 0);
  assert.ok(promptInput.reviewedFacts.every((fact) => fact.reviewStatus === "approved"));
  assert.ok(
    promptInput.reviewedFacts.some(
      (fact) => fact.id === "sejong_hunminjeongeum_28_letters",
    ),
  );
  assert.doesNotMatch(prompt, /sejong_private_feeling_pending/);
  assert.match(prompt, /\[서버 인물 설정\]/);
  assert.match(prompt, /\[최근 승인 대화\]/);
  assert.match(prompt, /\[검토 완료 사실 카드\]/);
  assert.match(prompt, /\[사용자 질문\]/);
});

test("the creation card replaces its draft while other date drafts remain pending", async () => {
  const knowledgeBase = await loadSejongKnowledgeBase();

  const hunminFacts = selectReviewedFactsForQuestion(
    knowledgeBase,
    "그러면 훈민정음을 정확히 12월 30일에 만든 것이 맞나요?",
  );
  assert.ok(hunminFacts.every((fact) => !fact.id.startsWith("sejong_date_")));
  assert.deepEqual(
    selectReviewedFactsForQuestion(knowledgeBase, "치평요람은 정확히 몇 월 며칠에 완성되었나요?"),
    [],
  );
  assert.deepEqual(
    selectReviewedFactsForQuestion(knowledgeBase, "정이한 파견과 공사 시작이 모두 1월 28일에 일어났나요? 각각 알려주세요."),
    [],
  );

  const approvedKnowledgeBase = {
    ...knowledgeBase,
    facts: knowledgeBase.facts.map((fact) =>
      fact.id.startsWith("sejong_date_")
        ? { ...fact, reviewStatus: "approved" }
        : fact,
    ),
  };

  const uijuFacts = selectReviewedFactsForQuestion(
    approvedKnowledgeBase,
    "정이한 파견과 공사 시작이 모두 1월 28일에 일어났나요? 각각 알려주세요.",
  ).map((fact) => fact.id);

  assert.ok(uijuFacts.includes("sejong_date_uiju_dispatch_month"));
  assert.ok(uijuFacts.includes("sejong_date_uiju_construction_start"));

  const promptInput = buildSejongPromptInput({
    knowledgeBase,
    request: {
      requestId: "turn_date_pending",
      text: "그러면 훈민정음을 정확히 12월 30일에 만든 것이 맞나요?",
    },
    reviewedFacts: selectReviewedFactsForQuestion(
      knowledgeBase,
      "그러면 훈민정음을 정확히 12월 30일에 만든 것이 맞나요?",
    ),
  });
  const prompt = buildSejongAnswerPrompt(promptInput);

  assert.doesNotMatch(prompt, /sejong_date_hunminjeongeum_creation_month/);
  assert.match(prompt, /sejong_hunminjeongeum_creation_year/);
  assert.match(prompt, /source_sillok_hunminjeongeum_creation_month/);
  assert.match(prompt, /표제 날짜는 음력 12월 30일.*정확한 창제일은 알 수 없다/);
  assert.deepEqual(knowledgeBase.facts.filter((fact) =>
    fact.sourceIds.includes("source_sillok_hunminjeongeum_creation_month")).map((fact) => fact.id),
  ["sejong_hunminjeongeum_creation_year"]);
});

test("answer validation only exposes server-approved fact IDs and sources", async () => {
  const knowledgeBase = await loadSejongKnowledgeBase();
  const request = {
    requestId: "turn_test_02",
    text: "훈민정음은 처음에 몇 글자였어요?",
  };
  const promptInput = buildSejongPromptInput({
    knowledgeBase,
    request,
    reviewedFacts: selectReviewedFactsForQuestion(knowledgeBase, request.text),
  });

  const answer = validateAnswerDraft(
    {
      kind: "grounded",
      text: "훈민정음은 처음에 스물여덟 글자였단다.",
      factIds: [
        "sejong_hunminjeongeum_28_letters",
        "sejong_private_feeling_pending",
      ],
    },
    promptInput,
    { answerId: "answer_test_02" },
  );

  assert.equal(answer.kind, "grounded");
  assert.deepEqual(answer.factIds, ["sejong_hunminjeongeum_28_letters"]);
  assert.equal(answer.sources.length, 1);
  assert.equal(answer.sources[0].id, "source_urihistory_hunminjeongeum");
});

test("invalid grounded draft becomes fallback instead of exposing unverified text", async () => {
  const knowledgeBase = await loadSejongKnowledgeBase();
  const request = { requestId: "turn_test_03", text: "세종은 커피를 마셨나요?" };
  const promptInput = buildSejongPromptInput({
    knowledgeBase,
    request,
    reviewedFacts: selectReviewedFactsForQuestion(knowledgeBase, request.text),
  });

  const answer = validateAnswerDraft(
    {
      kind: "grounded",
      text: "세종은 커피를 좋아했단다.",
      factIds: ["sejong_private_feeling_pending"],
    },
    promptInput,
    { answerId: "answer_test_03" },
  );

  assert.equal(answer.kind, "fallback");
  assert.deepEqual(answer.factIds, []);
  assert.deepEqual(answer.sources, []);
});

test("Gemini text extraction ignores thought parts and parses JSON fences", () => {
  const text = extractGeminiText({
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: "내부 추론" },
            {
              text: '```json\n{"kind":"conversation","text":"반갑구나.","factIds":[]}\n```',
            },
          ],
        },
      },
    ],
  });
  const draft = parseAnswerDraftFromText(text);

  assert.deepEqual(draft, {
    kind: "conversation",
    text: "반갑구나.",
    factIds: [],
  });
});

test("Gemini request retries retryable provider failures without exposing body", async () => {
  let calls = 0;
  const fetchMock = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("provider-secret-error", { status: 503 });
    }
    return Response.json({
      candidates: [{ content: { parts: [{ text: '{"kind":"conversation","text":"좋다.","factIds":[]}' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    });
  };
  const config = {
    ...readGeminiConfig({ GEMINI_API_KEY: "test-key" }),
    retryBaseDelayMs: 0,
  };

  const result = await requestGeminiCandidate("prompt", config, fetchMock, undefined, mockMeteredCall);

  assert.equal(calls, 2);
  assert.equal(result.attempts, 2);
  assert.equal(result.usage.totalTokens, 15);
  assert.doesNotMatch(result.text, /provider-secret-error|test-key/);
});

test("Gemini request maps rate limits to shared error code", async () => {
  const fetchMock = async () =>
    new Response("quota secret", { status: 429, headers: { "retry-after": "30" } });
  const config = {
    ...readGeminiConfig({ GEMINI_API_KEY: "test-key" }),
    retryBaseDelayMs: 0,
    maxAttempts: 1,
  };

  await assert.rejects(
    requestGeminiCandidate("prompt", config, fetchMock, undefined, mockMeteredCall),
    (error) => {
      assert.ok(error instanceof GeminiRequestError);
      assert.equal(error.code, "LIMIT_EXCEEDED");
      assert.equal(error.retryable, true);
      assert.equal(error.retryAfterSeconds, 30);
      assert.doesNotMatch(error.message, /quota secret|test-key/);
      return true;
    },
  );
});

test("coordinated Sejong turn passes session recent conversation and stores approved answer", async () => {
  const coordinator = new RequestCoordinator();
  const recentConversation = [
    {
      question: "훈민정음은 왜 만들었어요?",
      answer: {
        kind: "grounded",
        text: "백성들이 쉽게 글을 쓰도록 만들었단다.",
        factIds: ["sejong_hunminjeongeum_purpose"],
      },
    },
  ];
  let seenRecentConversation;
  let savedTurn;

  const result = await runCoordinatedSejongTurn({
    coordinator,
    request: {
      requestId: "turn_runner_01",
      text: "훈민정음은 처음에 몇 글자였어요?",
    },
    recentConversation,
    timeoutMs: 1000,
    generateTurn: async ({ recentConversation: generatedRecent }) => {
      seenRecentConversation = generatedRecent;
      return {
        requestId: "turn_runner_01",
        operation: "turn",
        status: "approved",
        answer: {
          answerId: "answer_runner_01",
          kind: "grounded",
          text: "훈민정음은 처음에 스물여덟 글자였단다.",
          factIds: ["sejong_hunminjeongeum_28_letters"],
          sources: [],
          personaVersion: "sejong-persona-v1",
          contentVersion: "sejong-content-v1",
        },
      };
    },
    onApprovedTurn: async (turn) => {
      savedTurn = turn;
    },
  });

  assert.equal(result.status, "approved");
  assert.deepEqual(seenRecentConversation, recentConversation);
  assert.equal(savedTurn.answer.factIds[0], "sejong_hunminjeongeum_28_letters");
});

test("coordinated Sejong turn discards late answer after session becomes inactive", async () => {
  const coordinator = new RequestCoordinator();
  let active = true;
  let saveCalls = 0;

  const result = await runCoordinatedSejongTurn({
    coordinator,
    request: { requestId: "turn_runner_02", text: "세종은 누구예요?" },
    timeoutMs: 1000,
    isSessionActive: () => active,
    generateTurn: async () => {
      active = false;
      return {
        requestId: "turn_runner_02",
        operation: "turn",
        status: "approved",
        answer: {
          answerId: "answer_runner_late",
          kind: "conversation",
          text: "늦게 도착한 답변",
          factIds: [],
          sources: [],
          personaVersion: "sejong-persona-v1",
          contentVersion: "sejong-content-v1",
        },
      };
    },
    onApprovedTurn: async () => {
      saveCalls += 1;
    },
  });

  assert.equal(result.status, "cancelled");
  assert.equal(saveCalls, 0);
});

test("coordinated Sejong turn rejects expired session before LLM call", async () => {
  const coordinator = new RequestCoordinator();
  let calls = 0;

  const result = await runCoordinatedSejongTurn({
    coordinator,
    request: { requestId: "turn_runner_03", text: "안녕" },
    isSessionActive: () => false,
    generateTurn: async () => {
      calls += 1;
      throw new Error("must not run");
    },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.code, "SESSION_EXPIRED");
  assert.equal(calls, 0);
});

test("Sejong turn fingerprint is stable for nested recent conversation keys", () => {
  const first = buildSejongTurnFingerprint({
    request: { requestId: "turn_runner_04", text: "안녕" },
    recentConversation: [
      {
        question: "이전 질문",
        answer: { kind: "conversation", text: "이전 답", factIds: [] },
      },
    ],
  });
  const second = buildSejongTurnFingerprint({
    recentConversation: [
      {
        answer: { factIds: [], text: "이전 답", kind: "conversation" },
        question: "이전 질문",
      },
    ],
    request: { text: "안녕", requestId: "turn_runner_04" },
  });

  assert.equal(first, second);
});


test("material merge keeps pending drafts out of prompts and returns updated Jiphyeonjeon source", async () => {
  const knowledgeBase = await loadSejongKnowledgeBase();
  const pendingIds = [
    "sejong_date_chipyeongyoram_completion_month",
    "sejong_date_uiju_dispatch_month", "sejong_date_uiju_construction_start", "sejong_date_uiju_construction_end",
  ];
  assert.equal(new Set(knowledgeBase.facts.map(f => f.id)).size, knowledgeBase.facts.length);
  assert.equal(new Set(knowledgeBase.sources.map(s => s.id)).size, knowledgeBase.sources.length);
  for (const fact of knowledgeBase.facts) {
    assert.ok(fact.sourceIds.every(id => knowledgeBase.sources.some(s => s.id === id)));
  }
  for (const id of pendingIds) {
    const fact = knowledgeBase.facts.find(f => f.id === id);
    assert.equal(fact?.reviewStatus, "pending", id);
    const selected = selectReviewedFactsForQuestion(knowledgeBase, fact.topic);
    const input = buildSejongPromptInput({knowledgeBase, request: {requestId: "pending_merge", text: fact.topic}, reviewedFacts: selected});
    assert.ok(!input.reviewedFacts.some(f => pendingIds.includes(f.id)));
    for (const pendingId of pendingIds) assert.ok(!buildSejongAnswerPrompt(input).includes(pendingId));
  }
  const request = {requestId: "jiphyeonjeon_merge", text: "집현전은 뭐 하는 곳이에요?"};
  const input = buildSejongPromptInput({knowledgeBase, request, reviewedFacts: selectReviewedFactsForQuestion(knowledgeBase, request.text)});
  assert.ok(input.reviewedFacts.some(f => f.id === "sejong_jiphyeonjeon_learning"));
  assert.ok(buildSejongAnswerPrompt(input).includes("source_urihistory_jiphyeonjeon"));
  const source = knowledgeBase.sources.find(s => s.id === "source_urihistory_jiphyeonjeon");
  assert.equal(source.title, "집현전(集賢殿) — 역주조선왕조실록");
  assert.equal(source.institution, "한국학중앙연구원 한국학진흥사업성과포털");
  assert.ok(source.url.startsWith("https://waks.aks.ac.kr/rsh/dir/rview.aspx?"));
  const answer = validateAnswerDraft({kind: "grounded", text: "집현전은 학문 연구와 인재 양성을 도왔단다.", factIds: ["sejong_jiphyeonjeon_learning", ...pendingIds]}, input);
  assert.deepEqual(answer.factIds, ["sejong_jiphyeonjeon_learning"]);
  assert.deepEqual(answer.sources, [{id: source.id, title: source.title, institution: source.institution, url: source.url}]);
});

for (const [question, factId, sourceId] of [
  ["측우기는 왜 만들었나요?", "sejong_cheugugi_purpose", "source_urihistory_cheugugi_agriculture"],
  ["앙부일구는 어떻게 시간을 알려주나요?", "sejong_angbuilgu_principle", "source_urihistory_angbuilgu"],
  ["농사직설은 어떤 책인가요?", "sejong_nongsajikseol_purpose", "source_urihistory_nongsajikseol"],
]) {
  test(`approved card and source are available for ${question}`, async () => {
    const knowledgeBase = await loadSejongKnowledgeBase();
    const request = { requestId: "reviewed_card", text: question };
    const reviewedFacts = selectReviewedFactsForQuestion(knowledgeBase, question);
    const input = buildSejongPromptInput({ knowledgeBase, request, reviewedFacts });
    const fact = reviewedFacts.find(item => item.id === factId);
    assert.equal(fact?.reviewStatus, "approved");
    const answer = validateAnswerDraft({ kind: "grounded", text: fact.text, factIds: [factId] }, input);
    assert.deepEqual(answer.factIds, [factId]);
    assert.deepEqual(answer.sources.map(source => source.id), [sourceId]);
  });
}
