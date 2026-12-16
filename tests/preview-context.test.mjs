import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { loadTs } from "./helpers/load-ts.mjs";

const { handleTurn } = loadTs("src/server/ai/http.ts");
const { getSessionStore } = loadTs("src/server/sessions/runtime.ts");
const { previewContextAnswerIds, requestTurn } = loadTs("src/features/chat/api.ts");
const { MAX_TURN_REQUESTS_PER_SESSION: maxRequests } = loadTs("src/lib/chat-limits.ts");
const origin = "http://localhost:3000";

function session(t) {
  const dir = mkdtempSync(join(tmpdir(), "sejong-preview-context-"));
  const env = {
    NEXT_PUBLIC_SEJONG_BASE_PATH: "/preview", APP_ORIGIN: origin, USAGE_DB_PATH: join(dir, "usage.sqlite"),
    USAGE_SESSION_PER_MINUTE: "100", OLLAMA_MODEL: "qwen3.5:4b-q4_K_M",
    USAGE_PROVIDER_PLANS: JSON.stringify({ "ollama:llm_generation": { mode: "free", maxCostMicros: 0 } }),
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const store = getSessionStore();
  const { token, generation: basis } = store.bootstrapBrowser(randomUUID());
  const id = randomUUID();
  const { sessionId } = store.prepareBrowserSession(token, basis, id);
  const { generation } = store.commitBrowserSession(token, basis, id, sessionId);
  const headers = { origin, host: "localhost:3000", cookie: "sejong_preview_session=" + token,
    "x-sejong-generation": generation, "x-sejong-session-id": sessionId, "content-type": "application/json" };
  t.after(() => {
    store.deleteBrowserSession(token, generation, sessionId);
    globalThis.sejongUsageLedger?.close();
    delete globalThis.sejongUsageLedger;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    binding: { sessionId, generation },
    post: (body, generate) => handleTurn(new NextRequest(origin + "/preview/api/turns", {
      method: "POST", headers, body: JSON.stringify(body),
    }), generate),
    handle: store.authenticateBrowserSession(token, generation, sessionId, false),
  };
}

function row(id, order, question = id) {
  return { status: "answered", observedArchiveOrder: order, question, answer: {
    answerId: id, kind: "conversation", text: id + " 답변", personaVersion: "test",
    contentVersion: "test", sources: [], factIds: [],
  } };
}

test("text HTTP follow-up uses approved voice references and excludes removed voice records", async t => {
  const { handle, post } = session(t);
  const question = "훈민정음은 왜 만들었나요?";
  const text = "백성들이 뜻을 쉽게 글로 적도록 만들었단다.";
  handle.appendApprovedTurn({ userText: question, answer: {
    ...row("voice_server_approved", 1).answer, kind: "grounded", text, factIds: ["sejong_hunminjeongeum_purpose"],
  } });
  const prompts = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { prompt } = JSON.parse(init.body); prompts.push(prompt);
    return Response.json({ response: JSON.stringify(prompt.includes("sejong_hunminjeongeum_promulgation_year")
      ? { kind: "grounded", text: "보통 1446년에 반포되었다고 한단다.", factIds: ["sejong_hunminjeongeum_promulgation_year"] }
      : { kind: "conversation", text: "어떤 것의 반포가 궁금한지 말해 주겠니?", factIds: [] }) });
  });
  const result = await (await post({ requestId: "voice_to_text", text: "그럼 반포는 언제 했나요?", contextAnswerIds: [],
    contextVoiceTurns: [{ question, text }] })).json();
  assert.equal(result.status, "approved");
  assert.deepEqual(result.answer.factIds, ["sejong_hunminjeongeum_promulgation_year"]);
  assert.equal(result.answer.sources.length, 2);
  await post({ requestId: "voice_removed", text: "그럼 반포는 언제 했나요?", contextAnswerIds: [], contextVoiceTurns: [] });
  assert.doesNotMatch(prompts[1], /sejong_hunminjeongeum_promulgation_year|백성들이 뜻/);
});

test("preview client and HTTP handler give the model only surviving session-owned answers", async t => {
  const { binding, handle, post } = session(t);
  const keep = row("surviving-id", 4);
  const old = row("deleted-id", 3);
  // Put the survivor outside the ten most recently appended server turns.
  for (const item of [keep, old, ...Array.from({ length: 10 }, (_, i) => row("removed-" + i, 1))]) {
    handle.appendApprovedTurn({ userText: item.question, answer: item.answer });
  }
  const ids = previewContextAnswerIds([old, keep, { ...keep, status: "failed" },
    { ...row("fixed-id", 5), fixed: true }, row("another-session-id", 5)], 4);
  assert.deepEqual(ids, ["surviving-id", "another-session-id"]);

  const prompts = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/api/turns")) {
      assert.equal(init.headers["X-Sejong-Session-Id"], binding.sessionId);
      const body = JSON.parse(init.body);
      return post(body);
    }
    assert.equal(new URL(url).pathname, "/api/generate");
    const { prompt } = JSON.parse(init.body);
    prompts.push(prompt);
    const text = prompt.includes("surviving-id 답변") ? "기억하고 있단다." : "처음 듣는구나.";
    return Response.json({ response: JSON.stringify({ kind: "conversation", text, factIds: [] }) });
  });
  const signal = new AbortController().signal;
  const request = { requestId: "follow", text: "기억하나요?" };
  const result = await requestTurn(request, signal, binding, ids);
  assert.equal(result.answer.text, "기억하고 있단다.");
  assert.doesNotMatch(prompts[0], /deleted-id|removed-|another-session-id/);
  assert.deepEqual(await requestTurn(request, signal, binding, []), result);
  assert.equal((await post({ ...request, text: "다른 질문", contextAnswerIds: [] })).status, 409);
  assert.equal(prompts.length, 1);

  // An older preview client still gets an answer, with no prior context.
  const legacy = await requestTurn({ ...request, requestId: "old-client" }, signal, binding);
  assert.equal(legacy.answer.text, "처음 듣는구나.");
  assert.match(prompts[1], /최근 승인 대화 없음/);
  assert.doesNotMatch(prompts[1], /surviving-id|deleted-id/);
  assert.equal(handle.getAnswer(keep.answer.answerId).text, keep.answer.text);
});

test("31st preview request accepts a session-sized selection and rejects malformed context", async t => {
  const { post } = session(t);
  const failed = async ({ request }) => ({ requestId: request.requestId, status: "failed", operation: "turn",
    code: "UNAVAILABLE", retryable: true, message: "retry" });
  for (let i = 0; i < 30; i++) {
    assert.equal((await post({ requestId: "retry-" + i, text: "질문" }, failed)).status, 503);
  }

  const body = { requestId: "after-thirty", text: "글".repeat(500),
    contextAnswerIds: Array.from({ length: maxRequests }, (_, i) => String(i).padStart(128, "x")) };
  const approved = async ({ request, recentConversation }) => {
    assert.deepEqual(recentConversation, []);
    return { requestId: request.requestId, status: "approved", operation: "turn", answer: row("new-id", 1).answer };
  };
  assert.equal((await post(body, approved)).status, 200);
  for (const invalid of [null, "ids", ["has spaces"], [{}], ["repeat", "repeat"], [...body.contextAnswerIds, "extra"]]) {
    assert.equal((await post({ ...body, contextAnswerIds: invalid }, approved)).status, 400);
  }
  assert.equal((await post({ ...body, history: ["untrusted"] }, approved)).status, 400);
});
