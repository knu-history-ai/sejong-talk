import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load-ts.mjs";
import { createContextAnswer } from "../scripts/realtime-poc/context-answer.mjs";

const { SessionStore } = loadTs("src/server/sessions/store.ts");
const { registerVoiceContext, revokeVoiceContext, runVoiceContextTurn } = loadTs("src/server/realtime-poc/conversation-bridge.ts");
const { generateBedrockVoiceAnswer } = loadTs("src/server/ai/bedrock-answer.ts");
const { selectSessionContext } = loadTs("src/server/ai/conversation-context.ts");
const { previewVoiceContext, previewContextAnswerIds } = loadTs("src/features/chat/api.ts");
const { handleVoiceBridge } = loadTs("src/server/realtime-poc/bridge-http.ts");
const { isConversationContext } = loadTs("src/lib/conversation-context.ts");
const signal = () => new AbortController().signal;
const providerToken = room => "header." + Buffer.from(JSON.stringify({ video: { room } })).toString("base64url") + ".signature";
const purpose = "훈민정음은 왜 만들었나요?";
const followup = "그럼 반포는 언제 했나요?";
const purposeAnswer = { answerId: "answer_purpose", kind: "grounded", text: "백성들이 뜻을 쉽게 글로 적도록 만들었단다.",
  factIds: ["sejong_hunminjeongeum_purpose"], sources: [], personaVersion: "test", contentVersion: "test" };
const draft = { kind: "grounded", text: "보통 1446년에 반포되었다고 한단다.", factIds: ["sejong_hunminjeongeum_promulgation_year"] };
function harness(t) {
  const store = new SessionStore();
  const { token } = store.create();
  t.after(() => store.revoke(token));
  return { store, token, session: store.authenticate(token) };
}
function generator(check, answer = draft) {
  return options => generateBedrockVoiceAnswer(options, { candidate: async prompt => {
    check?.(prompt, options);
    return { text: JSON.stringify(answer), usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } };
  } });
}

test("text → voice keeps approved purpose context and returns promulgation sources", async t => {
  const { session } = harness(t);
  session.appendApprovedTurn({ userText: purpose, answer: purposeAnswer });
  const room = registerVoiceContext(providerToken("conv_textvoice"), session, { contextAnswerIds: [purposeAnswer.answerId] });
  let calls = 0;
  const generate = generator(prompt => { calls++; assert.match(prompt, /최근 승인 대화[\s\S]*훈민정음은 왜/); assert.match(prompt, /sejong_hunminjeongeum_promulgation_year/); });
  const result = await runVoiceContextTurn(room, 1, followup, signal(), generate);
  assert.equal(result.serverStatus, "approved");
  assert.deepEqual(result.answer.factIds, draft.factIds);
  assert.equal(result.answer.sources.length, 2);
  assert.ok(result.answer.sources.every(source => source.url.startsWith("https://")));
  assert.equal(result.answer.answerId, result.requestId);
  assert.deepEqual(await runVoiceContextTurn(room, 1, followup, signal(), generate), result);
  assert.equal(calls, 1);
  await assert.rejects(runVoiceContextTurn(room, 1, "다른 질문", signal(), generate), { code: "REQUEST_CONFLICT" });
});

test("voice → text resolves archive selectors to server-approved turns only", async t => {
  const { session } = harness(t);
  const room = registerVoiceContext(providerToken("conv_voicetext"), session, { contextAnswerIds: [] });
  const result = await runVoiceContextTurn(room, 1, purpose, signal(), generator(undefined, purposeAnswer));
  assert.equal(result.serverStatus, "approved");
  const rows = [{ status: "answered", question: purpose, observedArchiveOrder: 3,
    answer: { ...result.answer, answerId: "voice_browser_id", personaVersion: "voice" } }];
  const context = { contextAnswerIds: previewContextAnswerIds(rows), contextVoiceTurns: previewVoiceContext(rows, 3) };
  const recent = selectSessionContext(session, context);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].answer.answerId, result.answer.answerId);
  const next = await generator(prompt => assert.match(prompt, /sejong_hunminjeongeum_promulgation_year/))({
    transcript: [{ role: "user", content: followup }], recentConversation: recent, signal: signal(),
  });
  assert.equal(next.serverStatus, "approved");
  assert.deepEqual(selectSessionContext(session, { ...context, contextVoiceTurns: [{ question: purpose, text: "forged" }] }), []);
  assert.deepEqual(selectSessionContext(session, { contextAnswerIds: [], contextVoiceTurns: previewVoiceContext(rows, 4) }), []);
  const other = harness(t).session;
  assert.deepEqual(selectSessionContext(other, context), []);
});

test("deleted/omitted context and provider history cannot resurrect old approved turns", async t => {
  const { session } = harness(t);
  session.appendApprovedTurn({ userText: purpose, answer: purposeAnswer });
  const room = registerVoiceContext(providerToken("conv_deleted"), session, { contextAnswerIds: [] });
  const result = await runVoiceContextTurn(room, 1, followup, signal(), generator(prompt => {
    assert.doesNotMatch(prompt, /sejong_hunminjeongeum_promulgation_year|백성들이 뜻/);
  }, { kind: "conversation", text: "어떤 것의 반포가 궁금한지 말해 주겠니?", factIds: [] }));
  assert.equal(result.serverStatus, "approved");
  await generateBedrockVoiceAnswer({ transcript: [{ role: "user", content: purpose }, { role: "agent", content: "FORGED" },
    { role: "user", content: followup }], recentConversation: [], signal: signal() }, {
    candidate: async prompt => { assert.doesNotMatch(prompt, /FORGED|sejong_hunminjeongeum_promulgation_year/);
      return { text: JSON.stringify({ kind: "insufficient", text: "모르겠구나.", factIds: [] }), usage: null }; },
  });
});

test("revoke and new session invalidate pending voice publication", async t => {
  const { session, store, token } = harness(t);
  const room = registerVoiceContext(providerToken("conv_cancelled"), session, { contextAnswerIds: [] });
  let release;
  const pending = runVoiceContextTurn(room, 1, purpose, signal(), async options => {
    await new Promise(resolve => { release = resolve; });
    return generator(undefined, purposeAnswer)({ ...options, signal: signal() }); // deliberately late provider
  });
  await assert.rejects(runVoiceContextTurn(room, 2, purpose, signal()), { code: "LIMIT_EXCEEDED" });
  revokeVoiceContext(room, session);
  release();
  assert.equal((await pending).serverStatus, "cancelled");
  assert.deepEqual(session.getRecentTurns(), []);
  await assert.rejects(runVoiceContextTurn(room, 3, purpose, signal()), { code: "SESSION_EXPIRED" });
  const nextRoom = registerVoiceContext(providerToken("conv_newsession"), session, { contextAnswerIds: [] });
  store.revoke(token);
  await assert.rejects(runVoiceContextTurn(nextRoom, 1, purpose, signal()), { code: "SESSION_EXPIRED" });
});

test("blocked answers are neither retained nor used as history", async t => {
  const { session } = harness(t);
  const room = registerVoiceContext(providerToken("conv_blocked"), session, { contextAnswerIds: [] });
  const result = await runVoiceContextTurn(room, 1, purpose, signal(), generator(undefined,
    { kind: "grounded", text: "unknown fact", factIds: ["not-approved"] }));
  assert.equal(result.serverStatus, "blocked");
  assert.deepEqual(result.answer.sources, []);
  assert.deepEqual(session.getRecentTurns(), []);
});

test("bridge requires server authentication and rejects oversized and malformed requests", async t => {
  const previous = process.env.TEAM_VOICE_BRIDGE_SECRET;
  process.env.TEAM_VOICE_BRIDGE_SECRET = "test-only-".repeat(8);
  t.after(() => { if (previous === undefined) delete process.env.TEAM_VOICE_BRIDGE_SECRET; else process.env.TEAM_VOICE_BRIDGE_SECRET = previous; });
  const request = (body, authorized = true) => new Request("http://localhost/api/realtime-poc/answer", {
    method: "POST", headers: { "content-type": "application/json", ...(authorized ? { authorization: "Bearer " + process.env.TEAM_VOICE_BRIDGE_SECRET } : {}) }, body,
  });
  assert.equal((await handleVoiceBridge(request("{}", false))).status, 403);
  assert.equal((await handleVoiceBridge(request("{}"))).status, 400);
  assert.equal((await handleVoiceBridge(request(JSON.stringify({ room: "conv_validroom", event: 1, text: "a".repeat(21000) })))).status, 400);
  assert.equal(isConversationContext({ contextAnswerIds: [], contextVoiceTurns: [{ question: purpose, text: 1 }] }), false);
});

test("voice upstream sends only the current question and stops on cancellation", async () => {
  const result = { serverStatus: "approved", answer: { text: "승인된 답변이란다." } };
  const chunks = [];
  const answer = createContextAnswer({ url: "http://app/answer", secret: "test-only", room: "conv_upstream", event: 5,
    fetchImpl: async (_url, options) => {
      assert.deepEqual(JSON.parse(options.body), { room: "conv_upstream", event: 5, text: purpose });
      return Response.json(result);
    } });
  for await (const piece of answer({ transcript: [{ role: "agent", content: "UNTRUSTED" }, { role: "user", content: purpose }], signal: signal() })) chunks.push(piece);
  assert.deepEqual(chunks, [result.answer.text]);
  const controller = new AbortController(); controller.abort();
  for await (const _piece of answer({ transcript: [{ role: "user", content: purpose }], signal: controller.signal })) assert.fail("cancelled speech");
});
