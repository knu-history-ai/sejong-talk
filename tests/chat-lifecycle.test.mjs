import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { approved, mountChat, textContent } from "./helpers/chat-lifecycle.mjs";

// Compare without editing either implementation:
// CHAT_LIFECYCLE_SOURCE_ROOT=/path/to/pr51-source node --test tests/chat-lifecycle.test.mjs
function setup(t, options) {
  const app = mountChat(options);
  t.after(() => app.dispose());
  return app;
}

async function start(app) {
  await app.click("세종대왕 만나기");
  await app.settle();
}

async function ask(app, question, response) {
  if (response) app.api.enqueue("POST", "/api/turns", response);
  app.type(question);
  app.submit();
  await app.settle();
}

async function reset(app) {
  app.click("새 대화");
  await app.click("새로 시작하기");
  await app.settle();
}

function hasText(app, text) {
  return app.all((node) => node.type === "p" && textContent(node) === text).length > 0;
}

const retryableFailure = { status: "failed", code: "UNAVAILABLE", message: "잠시 후 다시 시도해 주세요.", retryable: true };

for (const key of ["sejong-chat-history-v1", "sejong-chat-clear"]) {
  test(`intro receives other-tab deletion (${key}) without resurrecting deleted turns`, async (t) => {
    const app = setup(t);
    await start(app);
    await ask(app, "먼저 보관할 질문");
    await reset(app);
    assert.equal(app.savedChats().length, 1);
    await ask(app, "소개 화면에 남아 있던 질문");
    app.click("세종톡 소개 화면");
    await app.click("보관하고 돌아가기");
    assert.equal(app.isChat(), false);

    app.clearHistoryStorage();
    app.otherTabStorage(key, key === app.historyKey ? null : "other-tab-clear");
    await start(app);
    assert.deepEqual(app.savedChats(), [], "restart must not archive turns that another tab deleted");
    assert.deepEqual(app.questions(), []);
  });
}

test("session change preserves completed/failed turns for archival on recovery", async (t) => {
  const app = setup(t);
  await start(app);
  const answer = approved("원래 답변과 출처");
  await ask(app, "성공한 질문", answer);
  await ask(app, "실패한 질문", retryableFailure);

  app.otherTabStorage("sejong-session-change", "replacement-session");
  assert.deepEqual(app.questions(), ["성공한 질문", "실패한 질문"], "session change must not erase the transcript");
  assert.equal(hasText(app, answer.answer.text), true);
  assert.equal(app.textarea().props.disabled, true);
  await app.click("새 대화 시작하기");
  await app.settle();
  assert.deepEqual(app.savedChats()[0].turns.map((turn) => [turn.question, turn.status, turn.answer, turn.error?.message ?? null]), [
    ["성공한 질문", "answered", answer.answer, null],
    ["실패한 질문", "failed", null, retryableFailure.message],
  ]);
});

test("a delayed cross-tab clear cannot be undone by archiving the active conversation", async (t) => {
  const app = setup(t);
  await start(app);
  await ask(app, "삭제된 대화에 남아 있던 질문");
  app.clearHistoryStorage();
  app.storage.setItem("sejong-chat-clear", "clear-from-other-tab");

  app.click("세종톡 소개 화면");
  await app.click("보관하고 돌아가기");
  assert.equal(app.isChat(), false);
  assert.deepEqual(app.savedChats(), [], "an outdated active transcript must not be written back after another tab cleared storage");
});

test("session change cancels the pending turn without losing earlier answers or accepting late replies", async (t) => {
  const app = setup(t);
  await start(app);
  const answer = approved("이미 완료된 답변");
  await ask(app, "완료된 질문", answer);
  const pending = app.api.deferNext("POST", "/api/turns");
  await ask(app, "처리 중인 질문");
  const request = app.api.calls.at(-1);

  app.otherTabStorage("sejong-session-change", "another-session");
  assert.equal(request.signal.aborted, true);
  pending.resolve(approved("늦게 도착한 답변"));
  await app.settle();
  assert.deepEqual(app.questions(), ["완료된 질문", "처리 중인 질문"]);
  assert.equal(hasText(app, "답변 준비를 멈췄어요."), true);
  assert.equal(hasText(app, "늦게 도착한 답변"), false);
  await app.click("새 대화 시작하기");
  await app.settle();
  assert.deepEqual(app.savedChats()[0].turns.map((turn) => [turn.question, turn.status, turn.answer]), [
    ["완료된 질문", "answered", answer.answer],
    ["처리 중인 질문", "cancelled", null],
  ]);
});

test("session notification storage failure does not prevent successful start and subsequent question", async (t) => {
  const app = setup(t);
  app.storage.failedWrites.add("sejong-session-change");
  await start(app);
  assert.equal(app.isChat(), true, "successful API creation must open the conversation");
  assert.equal(app.storage.writes.some((write) => write.key === "sejong-session-change" && write.failed), true);
  await ask(app, "저장 알림이 실패해도 질문 가능");
  assert.equal(hasText(app, approved().answer.text), true);
});

test("session notification storage failure does not interrupt reset", async (t) => {
  const app = setup(t);
  await start(app);
  const answer = approved("보관할 답변");
  await ask(app, "보관할 질문", answer);
  app.storage.failedWrites.add("sejong-session-change");
  await reset(app);
  assert.equal(app.api.count("POST", "/api/sessions"), 2, "reset must create a replacement session despite notification failure");
  assert.equal(app.api.count("DELETE", "/api/sessions/current"), 0, "reset uses the server's atomic replacement");
  assert.equal(app.storage.writes.at(-1).failed, true);
  assert.deepEqual(app.questions(), []);
  assert.deepEqual(app.savedChats()[0].turns[0].answer, answer.answer);
  await ask(app, "초기화 후 새 질문");
  assert.deepEqual(app.questions(), ["초기화 후 새 질문"]);
});

test("retrying after a transport loss uses the same logical start; the next action uses a fresh pair", async t => {
  const app = setup(t);
  const transport = Promise.withResolvers();
  app.api.enqueue("POST", "/api/sessions", transport.promise);
  const starting = start(app);
  transport.reject(new TypeError("connection lost"));
  await starting;
  assert.equal(app.isChat(), false);
  await start(app);
  assert.equal(app.isChat(), true);
  const [first, retry] = app.api.calls.map(call => call.headers);
  assert.match(first["x-sejong-start-id"], /^[0-9a-f-]{36}$/);
  assert.notEqual(first["x-sejong-start-id"], first["x-sejong-start-proof"]);
  assert.deepEqual(retry, first);
  assert.equal(app.storage.writes.filter(write => write.key === "sejong-session-change").length, 1);

  await reset(app);
  const afterSuccess = app.api.calls.at(-1).headers;
  assert.notEqual(afterSuccess["x-sejong-start-id"], first["x-sejong-start-id"]);
  assert.notEqual(afterSuccess["x-sejong-start-proof"], first["x-sejong-start-proof"]);
});

test("a definitive failure releases the logical start without adopting a session or retrying automatically", async t => {
  const app = setup(t);
  app.api.enqueue("POST", "/api/sessions", { status: "failed", code: "SESSION_EXPIRED", message: "대화가 만료되었습니다." });
  await start(app);
  assert.equal(app.api.calls.length, 1);
  assert.equal(app.isChat(), false);
  assert.equal(app.storage.getItem("sejong-session-change"), null);

  await start(app);
  assert.equal(app.isChat(), true);
  assert.notEqual(app.api.calls[1].headers["x-sejong-start-id"], app.api.calls[0].headers["x-sejong-start-id"]);
});

for (const [caseName, lostResponse] of [
  ["disconnected request", () => Promise.resolve().then(() => { throw new TypeError("connection lost"); })],
  ["unreadable response", () => new SyntaxError("Unexpected end of JSON input")],
]) {
  test(`reload resumes the same session start after a ${caseName}`, async t => {
    const app = setup(t);
    app.browserHistory.replaceState({ existing: true });
    app.api.enqueue("POST", "/api/sessions", lostResponse());
    await start(app);
    const original = app.api.calls[0].headers;
    assert.equal(app.isChat(), false);

    const reloaded = setup(t, { browserHistory: app.browserHistory });
    await start(reloaded);
    assert.equal(reloaded.isChat(), true);
    assert.deepEqual({ ...reloaded.api.calls[0].headers }, { ...original });
    assert.deepEqual({ ...app.browserHistory.state }, { existing: true });
  });
}

test("a different history entry does not reuse a pending chat start", async t => {
  const app = setup(t);
  app.api.enqueue("POST", "/api/sessions", Promise.resolve().then(() => { throw new TypeError("connection lost"); }));
  await start(app);
  const opened = setup(t);
  await start(opened);
  assert.notEqual(opened.api.calls[0].headers["x-sejong-start-id"], app.api.calls[0].headers["x-sejong-start-id"]);
});

test("the chat starts, answers, and saves with only getRandomValues available", async t => {
  const app = setup(t, { crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) } });
  await start(app);
  const { headers } = app.api.calls[0];
  const v4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  assert.match(headers["x-sejong-start-id"], v4);
  assert.match(headers["x-sejong-start-proof"], v4);
  assert.notEqual(headers["x-sejong-start-id"], headers["x-sejong-start-proof"]);
  await ask(app, "훈민정음은 왜 만들었나요?");
  app.click("세종톡 소개 화면");
  await app.click("보관하고 돌아가기");
  assert.deepEqual(app.savedChats().map(chat => chat.title), ["훈민정음은 왜 만들었나요?"]);
});

test("starting from home does not write a duplicate revision after successful archival", async t => {
  const app = setup(t);
  await start(app);
  await ask(app, "한 번만 보관할 질문");
  app.click("세종톡 소개 화면");
  await app.click("보관하고 돌아가기");
  assert.equal(app.isChat(), false);
  const numberOfArchiveWrites = () => app.storage.writes.filter(write => write.key.startsWith("sejong-chat-item-")).length;
  assert.equal(numberOfArchiveWrites(), 1);

  await start(app);
  assert.equal(app.isChat(), true);
  assert.equal(numberOfArchiveWrites(), 1);
  assert.deepEqual(app.savedChats().map(chat => chat.title), ["한 번만 보관할 질문"]);
});

for (const action of ["ask", "retry"]) {
  test(`delayed delete blocks queued ${action} before rerender`, async (t) => {
    const app = setup(t);
    await start(app);
    await ask(app, "삭제할 질문", action === "retry" ? retryableFailure : approved());
    if (action === "ask") app.type("삭제 중 보내면 안 되는 질문");
    const queued = action === "ask" ? app.form().props.onSubmit : app.button("다시 시도").props.onClick;
    app.click("이전 대화");
    app.click("모든 대화 기록 삭제");
    const deletion = app.api.deferNext("DELETE", "/api/sessions/current");
    const before = app.api.count("POST", "/api/turns");

    // The old handler fires before the disabled UI is committed.
    const deleting = app.button("모두 삭제하기").props.onClick();
    queued({ preventDefault() {} });
    app.flush();
    await app.settle();
    assert.equal(app.api.count("POST", "/api/turns"), before, "delete must block new requests synchronously");
    assert.deepEqual(app.questions(), [], "a blocked handler must not append a loading turn");
    assert.equal(app.textarea().props.disabled, true);
    deletion.resolve({ status: "deleted" });
    await deleting;
    await app.settle();
    assert.equal(app.isChat(), false);
  });
}

test("unanswered voice question before switching to text stays in original order when archived", async (t) => {
  const app = mountChat({ voiceModeEnabled: true, voiceConfigured: true });
  t.after(() => app.dispose());
  await start(app);

  await app.click("음성 대화 시작");
  assert.equal(app.voice.active(), true);
  app.voice.emitLines([{ role: "user", text: "첫 음성 질문" }]);

  await app.click("글로 질문");
  await app.settle();
  assert.equal(app.voice.active(), false);
  const textAnswer = approved("글 답변");
  await ask(app, "글 질문", textAnswer);

  await app.click("음성 대화 시작");
  assert.equal(app.voice.active(), true);
  app.voice.emitLines([
    { role: "user", text: "첫 음성 질문" },
    { role: "user", text: "새 음성 질문" },
    { role: "agent", text: "새 음성 답변" },
  ]);

  app.click("세종톡 소개 화면");
  await app.click("보관하고 돌아가기");
  await app.settle();
  assert.equal(app.isChat(), false);
  assert.deepEqual(
    app.savedChats()[0].turns.map((turn) => [turn.question, turn.status, turn.answer?.text ?? null]),
    [
      ["첫 음성 질문", "cancelled", null],
      ["글 질문", "answered", "글 답변"],
      ["새 음성 질문", "answered", "새 음성 답변"],
    ],
  );
});

for (const action of ["home", "reset"]) {
  test(`other-tab clear during pending voice disconnect (${action}) does not resurrect deleted voice turns`, async (t) => {
    const app = mountChat({ voiceModeEnabled: true, voiceConfigured: true });
    t.after(() => app.dispose());
    await start(app);

    await app.click("음성 대화 시작");
    app.voice.emitLines([
      { role: "user", text: "음성 질문" },
      { role: "agent", text: "음성 답변" },
    ]);

    let releaseStop;
    const stopPromise = new Promise((resolve) => { releaseStop = resolve; });
    app.voice.setStop(() => stopPromise);

    let pendingAction;
    if (action === "home") {
      app.click("세종톡 소개 화면");
      pendingAction = app.click("보관하고 돌아가기");
    } else {
      app.click("새 대화");
      pendingAction = app.click("새로 시작하기");
    }
    await app.settle();

    app.otherTabStorage(app.historyKey, null);
    app.otherTabStorage("sejong-chat-clear", "other-tab-clear");
    releaseStop();
    await pendingAction;
    await app.settle();

    assert.deepEqual(app.savedChats(), [], "deleted voice transcript must not be re-archived after voiceStop finishes");
    await start(app);
    assert.deepEqual(app.savedChats(), []);
  });
}

test("deleteAllChats skips revoking the server session if another tab already created a replacement session", async (t) => {
  const app = mountChat({ voiceModeEnabled: true, voiceConfigured: true });
  t.after(() => app.dispose());
  await start(app);

  // Simulate Tab A creating a replacement session while Tab B's voiceStop is in progress before deleteChatSession.
  let releaseStop;
  const stopPromise = new Promise((resolve) => { releaseStop = resolve; });
  await app.click("음성 대화 시작");
  app.voice.setStop(() => stopPromise);

  app.click("이전 대화");
  app.click("모든 대화 기록 삭제");
  const deleting = app.click("모두 삭제하기");
  await app.settle();

  app.otherTabStorage("sejong-session-change", "new-session-from-tab-a");
  releaseStop();
  await deleting;
  await app.settle();

  assert.equal(app.api.count("DELETE", "/api/sessions/current"), 0, "must not revoke a replacement session started in another tab");
});

test("deleteAllChats still revokes the server session when localStorage is full and clear marker write fails", async (t) => {
  const app = setup(t);
  await start(app);
  app.storage.failedWrites.add("sejong-chat-clear");

  app.click("이전 대화");
  app.click("모든 대화 기록 삭제");
  await app.click("모두 삭제하기");
  await app.settle();

  assert.equal(app.api.count("DELETE", "/api/sessions/current"), 1, "server session revocation must still run when clear marker hits QuotaExceededError");
  assert.equal(app.api.calls.at(-1).headers?.["x-sejong-session-id"], "session-1");
});

test("delayed history deletion targets the tab's own session when no replacement notification arrived", async (t) => {
  const app = mountChat({ voiceModeEnabled: true, voiceConfigured: true });
  t.after(() => app.dispose());
  await start(app);
  await reset(app);

  const voiceStop = Promise.withResolvers();
  app.voice.setStop(() => voiceStop.promise);
  app.click("이전 대화");
  app.click("모든 대화 기록 삭제");
  const deleting = app.click("모두 삭제하기");
  await app.settle();
  assert.equal(app.api.count("DELETE", "/api/sessions/current"), 0);

  voiceStop.resolve();
  await deleting;
  await app.settle();
  assert.equal(app.api.count("DELETE", "/api/sessions/current"), 1);
  assert.equal(app.api.calls.at(-1).headers?.["x-sejong-session-id"], "session-2");
  assert.equal(app.isChat(), false);
});
