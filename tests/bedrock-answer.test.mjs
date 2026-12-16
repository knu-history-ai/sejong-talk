import test from "node:test";
import assert from "node:assert/strict";
import { requestBedrockCandidate, BedrockError, BEDROCK_MODEL, BEDROCK_REGION } from "../src/server/ai/bedrock-request.ts";
import { sejongFailureMessage } from "../src/server/ai/failure-message.ts";
import { createBedrockAnswer, generateBedrockVoiceAnswer } from "../src/server/ai/bedrock-answer.ts";

const usage = { inputTokens: 20, outputTokens: 10, totalTokens: 30 };
const input = (text = "훈민정음은 몇 글자야?") => ({ transcript: [{ role: "user", content: text }], signal: new AbortController().signal });
const grounded = { kind: "grounded", text: "훈민정음은 처음에 스물여덟 글자였단다.", factIds: ["sejong_hunminjeongeum_28_letters"] };
const candidate = (draft) => async () => ({ text: typeof draft === "string" ? draft : JSON.stringify(draft), usage });
const response = (text) => ({ output: { message: { role: "assistant", content: [{ text }] } }, stopReason: "end_turn", usage, $metadata: {} });
const collect = async (generator) => { const pieces = []; for await (const piece of generator) pieces.push(piece); return pieces; };

for (const failure of [{ name: "ServiceUnavailableException" }, { name: "InternalServerException" }, { name: "ModelNotReadyException" }, { code: "ECONNRESET" }]) {
  test(`transient ${JSON.stringify(failure)} retries once and preserves usage`, async () => {
    let calls = 0;
    const metrics = [];
    const result = await requestBedrockCandidate("private-question", {
      send: async () => {
        if (++calls === 1) throw Object.assign(new Error("SECRET"), failure);
        return response("recovered");
      }, log: (event) => metrics.push(event),
    });
    assert.equal(calls, 2);
    assert.equal(result.text, "recovered");
    assert.deepEqual(result.usage, usage);
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].attempts, 2);
    assert.doesNotMatch(JSON.stringify(metrics), /SECRET|private-question|recovered/);
  });
}

test("persistent transient failure stops after two attempts", async () => {
  let calls = 0;
  await assert.rejects(requestBedrockCandidate("q", { send: async () => {
    calls += 1;
    throw Object.assign(new Error("SECRET"), { name: "ServiceUnavailableException" });
  } }), { code: "UNAVAILABLE" });
  assert.equal(calls, 2);
});

for (const mode of ["cancel", "timeout"]) {
  test(`${mode} during retry backoff prevents another call`, async () => {
    const controller = new AbortController();
    let calls = 0;
    const metrics = [];
    await assert.rejects(requestBedrockCandidate("q", {
      signal: controller.signal, timeoutMs: mode === "timeout" ? 20 : 1000,
      send: async () => {
        calls += 1;
        if (mode === "cancel") setTimeout(() => controller.abort(), 10);
        throw Object.assign(new Error("SECRET"), { name: "ServiceUnavailableException" });
      }, log: (event) => metrics.push(event),
    }), { code: mode === "cancel" ? "CANCELLED" : "UPSTREAM_TIMEOUT" });
    assert.equal(calls, 1);
    assert.equal(metrics[0].attempts, 1);
  });
}

for (const code of ["UNAVAILABLE", "UPSTREAM_TIMEOUT", "FORBIDDEN", "LIMIT_EXCEEDED"]) {
  test(`${code} publishes fixed Sejong guidance while retaining failure diagnostics`, async () => {
    const logs = [];
    const failingCandidate = async () => { throw new BedrockError(code); };
    const result = await generateBedrockVoiceAnswer(input("한국인은 왜 만드셨나요?"), { candidate: failingCandidate });
    assert.equal(result.serverStatus, "failed");
    assert.equal(result.answer, null);
    assert.equal(result.blockReason, code);
    const pieces = await collect(createBedrockAnswer({ candidate: failingCandidate, log: (event) => logs.push(event) })(input()));
    assert.deepEqual(pieces, [sejongFailureMessage(code)]);
    assert.match(pieces[0], /구나.*주겠느냐/);
    assert.equal(logs[0].reason, code);
    assert.equal(logs[0].status, "failed");
  });
}

test("Tokyo Haiku request uses SDK cancellation, bounded output and observed usage", async () => {
  const metrics = [];
  const result = await requestBedrockCandidate("private-question", { send: async (command, options) => {
    assert.equal(BEDROCK_REGION, "ap-northeast-1");
    assert.equal(command.input.modelId, "jp.anthropic.claude-haiku-5-5");
    assert.equal(BEDROCK_MODEL, command.input.modelId);
    assert.deepEqual(command.input.inferenceConfig, { maxTokens: 1000 });
    assert.ok(options.abortSignal instanceof AbortSignal);
    return response("private-answer");
  }, log: (event) => metrics.push(event) });
  assert.deepEqual(result.usage, usage);
  assert.equal(metrics[0].status, "completed");
  assert.doesNotMatch(JSON.stringify(metrics), /private-question|private-answer/);
});

for (const [name, code] of [["AccessDeniedException", "FORBIDDEN"], ["CredentialsProviderError", "FORBIDDEN"], ["ThrottlingException", "LIMIT_EXCEEDED"], ["ModelTimeoutException", "UPSTREAM_TIMEOUT"], ["Error", "UNAVAILABLE"]]) {
  test(`provider ${name} is sanitized and classified as ${code}`, async () => {
    const metrics = [];
    await assert.rejects(requestBedrockCandidate("question", { send: async () => { throw Object.assign(new Error("SECRET raw response"), { name }); }, log: (event) => metrics.push(event) }), (error) => error.code === code && !error.message.includes("SECRET") && !error.cause);
    assert.equal(metrics[0].status, "failed");
    assert.equal(metrics[0].attempts, 1);
    assert.doesNotMatch(JSON.stringify(metrics), /SECRET/);
  });
}

test("pre-abort never calls model", async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(requestBedrockCandidate("q", { signal: controller.signal, send: async () => { assert.fail("must not call"); } }), { code: "CANCELLED" });
});

for (const mode of ["cancel", "timeout"]) {
  test(`${mode} returns promptly and excludes late model completion`, async () => {
    const controller = new AbortController();
    let release, providerSignal;
    const metrics = [];
    const running = requestBedrockCandidate("q", { signal: controller.signal, timeoutMs: mode === "timeout" ? 10 : 1000,
      send: (_command, options) => { providerSignal = options.abortSignal; return new Promise((resolve) => { release = resolve; }); }, log: (event) => metrics.push(event) });
    if (mode === "cancel") controller.abort();
    await assert.rejects(running, { code: mode === "cancel" ? "CANCELLED" : "UPSTREAM_TIMEOUT" });
    assert.equal(providerSignal.aborted, true);
    release(response("late-secret"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].status, mode === "cancel" ? "cancelled" : "failed");
  });
}

test("truncated/empty provider responses are not accepted", async () => {
  for (const output of [{ ...response("text"), stopReason: "max_tokens" }, response("")]) {
    await assert.rejects(requestBedrockCandidate("q", { send: async () => output }), { code: "UNAVAILABLE" });
  }
});

test("approved answer retains sources and is published once after validation", async () => {
  const result = await generateBedrockVoiceAnswer(input(), { candidate: candidate(grounded) });
  assert.equal(result.serverStatus, "approved");
  assert.ok(result.answer.sources.length > 0);
  assert.deepEqual(result.answer.factIds, grounded.factIds);
  const log = [];
  const citations = [];
  const answer = createBedrockAnswer({
    candidate: candidate(grounded),
    log: event => log.push(event),
    onGrounding: grounding => citations.push(grounding),
  });
  assert.deepEqual(await collect(answer(input())), [grounded.text]);
  assert.equal(log[0].status, "approved");
  assert.doesNotMatch(JSON.stringify(log), /스물여덟|source_urihistory/);
  assert.deepEqual(citations, [{ factIds: grounded.factIds, sourceIds: result.answer.sources.map(source => source.id) }]);
});

test("Hunminjeongeum answers carry the source for the question asked", async () => {
  const cases = [
    {
      question: "한글은 언제 만들어졌다고 알려졌나요?",
      fact: "sejong_hunminjeongeum_creation_year",
      excluded: "sejong_hunminjeongeum_promulgation_year",
      evidence: /1443년.*음력 12월/,
      text: "1443년 음력 12월에 만들었단다.",
      urls: ["https://sillok.history.go.kr/id/kda_12512030_002"],
    },
    {
      question: "훈민정음을 언제 반포했나요?",
      fact: "sejong_hunminjeongeum_promulgation_year",
      excluded: "sejong_hunminjeongeum_creation_year",
      evidence: /1446년.*정확한 반포일은 이 기사로 확인할 수 없다/,
      text: "보통 1446년에 반포되었다고 한단다. 정확한 반포일은 알기 어렵구나.",
      urls: [
        "https://sillok.history.go.kr/id/kda_12809029_004",
        "https://contents.history.go.kr/front/hm/print.do?levelId=hm_091_0020&treeId=020405",
      ],
    },
    {
      question: "훈민정음을 왜 만들었나요?",
      fact: "sejong_hunminjeongeum_purpose",
      excluded: "sejong_hunminjeongeum_creation_year",
      evidence: /백성들이 자기 뜻을 쉽게 글로 적을 수 있도록/,
      text: "백성들이 자기 뜻을 쉽게 글로 적을 수 있게 만들었단다.",
      urls: ["https://contents.history.go.kr/mobile/kc/view.do?levelId=kc_r300900"],
    },
  ];
  for (const { question, fact, excluded, evidence, text, urls } of cases) {
    const result = await generateBedrockVoiceAnswer(input(question), {
      candidate: async (prompt) => {
        assert.match(prompt, evidence, question);
        assert.ok(prompt.includes(fact), question);
        assert.ok(!prompt.includes(excluded), question);
        return candidate({ kind: "grounded", text, factIds: [fact] })();
      },
    });
    assert.equal(result.serverStatus, "approved", question);
    assert.deepEqual(result.answer.factIds, [fact], question);
    assert.deepEqual(result.answer.sources.map((source) => source.url), urls, question);
    const wrong = await generateBedrockVoiceAnswer(input(question), {
      candidate: candidate({ kind: "grounded", text, factIds: [excluded] }),
    });
    assert.equal(wrong.blockReason, "VALIDATION_FAILED", question);
    assert.deepEqual(wrong.answer.sources, [], question);
  }

  const comparison = await generateBedrockVoiceAnswer(input("한글 만들고 바로 사람들한테 알려줬어요?"), {
    candidate: candidate({
      kind: "grounded",
      text: "1443년에 만들었고, 보통 1446년에 반포되었다고 한단다.",
      factIds: ["sejong_hunminjeongeum_creation_year", "sejong_hunminjeongeum_promulgation_year"],
    }),
  });
  assert.equal(comparison.serverStatus, "approved");
  assert.deepEqual(new Set(comparison.answer.sources.map((source) => source.url)), new Set([
    ...cases[0].urls,
    ...cases[1].urls,
  ]));
});

test("a voice follow-up can cite promulgation after a creation question", async () => {
  const question = "그럼 반포는 언제 했나요?";
  const fact = "sejong_hunminjeongeum_promulgation_year";
  const transcript = [
    { role: "user", content: "훈민정음을 언제 만들었나요?" },
    { role: "agent", content: "1443년 음력 12월에 만들었단다." },
    { role: "user", content: question },
  ];
  const draft = { kind: "grounded", text: "보통 1446년에 반포되었다고 한단다.", factIds: [fact] };
  const options = { candidate: candidate(draft) };
  const answer = await generateBedrockVoiceAnswer({ ...input(question), transcript }, options);
  assert.equal(answer.serverStatus, "approved");
  assert.deepEqual(answer.answer.factIds, [fact]);
  assert.deepEqual(answer.answer.sources.map((source) => source.url), [
    "https://sillok.history.go.kr/id/kda_12809029_004",
    "https://contents.history.go.kr/front/hm/print.do?levelId=hm_091_0020&treeId=020405",
  ]);
  for (const earlier of [[], [{ role: "agent", content: "훈민정음을 만들었단다." }]]) {
    const followUpOnly = [{ role: "user", content: question }];
    const result = await generateBedrockVoiceAnswer({ ...input(question), transcript: [...earlier, ...followUpOnly] }, options);
    assert.equal(result.blockReason, "VALIDATION_FAILED");
  }
});

const creationTiming = {
  card: "sejong_hunminjeongeum_creation_year",
  text: "1443년 음력 12월에 만들었단다.",
  urls: ["https://sillok.history.go.kr/id/kda_12512030_002"],
};
const promulgationTiming = {
  card: "sejong_hunminjeongeum_promulgation_year",
  text: "보통 1446년에 반포되었다고 한단다.",
  urls: [
    "https://sillok.history.go.kr/id/kda_12809029_004",
    "https://contents.history.go.kr/front/hm/print.do?levelId=hm_091_0020&treeId=020405",
  ],
};
const calendarYearHistory = [
  { role: "user", content: "훈민정음은 1443년에 만들었나요?" },
  { role: "agent", content: creationTiming.text },
];

for (const [name, question, { card, text, urls }, history = []] of [
  ["calendar-year follow-up", "그럼 반포는요?", promulgationTiming, calendarYearHistory],
  ["creation timing", "훈민정음 창제 시점을 알려 주세요.", creationTiming],
  ["promulgation timing", "훈민정음의 반포 시점을 알려 주세요.", promulgationTiming],
]) {
  test(`voice pipeline approves the correct source for ${name}`, async () => {
    const turn = input(question);
    const result = await generateBedrockVoiceAnswer({ ...turn, transcript: [...history, ...turn.transcript] }, {
      candidate: candidate({ kind: "grounded", text, factIds: [card] }),
    });
    assert.equal(result.serverStatus, "approved");
    assert.equal(result.answer.kind, "grounded");
    assert.equal(result.answer.text, text);
    assert.deepEqual(result.answer.factIds, [card]);
    assert.deepEqual(result.answer.sources.map((source) => source.url), urls);
  });
}

for (const draft of ["broken SECRET", { ...grounded, factIds: ["unknown"] }, { ...grounded, factIds: [...grounded.factIds, "unknown"] }, { ...grounded, text: "x".repeat(401) }, { kind: "fallback", text: "SECRET", factIds: [] }]) {
  test(`invalid candidate ${JSON.stringify(draft).slice(0, 60)} only publishes fixed fallback`, async () => {
    const result = await generateBedrockVoiceAnswer(input(), { candidate: candidate(draft) });
    assert.equal(result.serverStatus, "blocked");
    assert.equal(result.blockReason, "VALIDATION_FAILED");
    assert.equal(result.answer.kind, "fallback");
    assert.doesNotMatch(result.answer.text, /SECRET/);
    assert.deepEqual(result.answer.sources, []);
  });
}

test("insufficient evidence is distinct from validation/model failure and uses fixed guidance", async () => {
  const result = await generateBedrockVoiceAnswer(input(), { candidate: candidate({ kind: "insufficient", text: "SECRET", factIds: [] }) });
  assert.equal(result.blockReason, "INSUFFICIENT_EVIDENCE");
  assert.equal(result.validationStatus, "completed");
  assert.doesNotMatch(result.answer.text, /SECRET/);
});

test("cancelled late candidate is never published or logged as approved", async () => {
  const controller = new AbortController();
  let release, started;
  const ready = new Promise((resolve) => { started = resolve; });
  const logs = [];
  const answer = createBedrockAnswer({ candidate: () => { started(); return new Promise((resolve) => { release = resolve; }); }, log: (event) => logs.push(event) });
  const running = collect(answer({ ...input(), signal: controller.signal }));
  await ready; controller.abort(); release({ text: JSON.stringify(grounded), usage });
  assert.deepEqual(await running, []);
  assert.equal(logs[0].status, "cancelled");
});

test("history is request-local bounded context, never approved evidence", async () => {
  const prompts = [];
  const answer = createBedrockAnswer({ candidate: async (prompt) => { prompts.push(prompt); return candidate({ kind: "conversation", text: "반갑구나.", factIds: [] })(); } });
  await collect(answer({ ...input("안녕"), transcript: [{ role: "user", content: "prior-question" }, { role: "agent", content: "prior-answer" }, { role: "user", content: "안녕" }] }));
  await collect(answer(input("안녕")));
  assert.match(prompts[0], /prior-question/);
  assert.match(prompts[0], /최근 승인 대화\]\n- 최근 승인 대화 없음/);
  assert.doesNotMatch(prompts[1], /prior-question|prior-answer/);
});

test("empty transcript and cancelled-before-start produce no output or call", async () => {
  const answer = createBedrockAnswer({ candidate: async () => assert.fail("no call") });
  assert.deepEqual(await collect(answer({ ...input(), transcript: [] })), []);
  const controller = new AbortController(); controller.abort();
  assert.deepEqual(await collect(answer({ ...input(), signal: controller.signal })), []);
});
