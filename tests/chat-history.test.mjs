import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load-ts.mjs";
const { readSavedChats, saveChat, clearSavedChats, mergeConversationTurns, runExclusive, CHAT_HISTORY_KEY, CHAT_CLEAR_EVENT_KEY } = loadTs("src/features/chat/chat-history.ts");
function storage() {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
}
function chat(id) {
  return { id, title: "세종의 업적", savedAt: "2026-10-07T00:00:00Z", sample: false, turns: [
    { question: "업적은?", status: "answered", answer: { answerId: "answer-1", text: "답변", sources: [{ id: "source-1", title: "출처", institution: "기관", url: "https://example.org" }] } },
    { question: "이어서 질문", status: "loading", answer: null },
  ] };
}
test("saved chats retain answers and sources across storage reads without changing active turns", () => {
  const disk = storage();
  const current = chat("one");
  saveChat(disk, current);
  const [saved] = readSavedChats(disk);
  assert.equal(saved.turns[0].answer.sources[0].url, "https://example.org");
  assert.equal(saved.turns[1].status, "cancelled");
  assert.equal(current.turns[1].status, "loading");
  saveChat(disk, current);
  assert.equal(readSavedChats(disk).length, 1);
});
test("archives keep newest thirty chats and skip empty conversations", () => {
  const disk = storage();
  for (let i = 0; i < 31; i++) saveChat(disk, chat(String(i)));
  assert.equal(readSavedChats(disk).length, 30);
  assert.equal(readSavedChats(disk)[0].id, "30");
  saveChat(disk, { ...chat("empty"), turns: [] });
  assert.equal(readSavedChats(disk)[0].id, "30");
});
test("corrupted or unavailable storage fails without overwriting existing records", () => {
  const disk = storage();
  disk.setItem(CHAT_HISTORY_KEY, "broken-json");
  assert.throws(() => saveChat(disk, chat("one")));
  assert.equal(disk.getItem(CHAT_HISTORY_KEY), "broken-json");
  assert.throws(() => saveChat({ getItem: () => null, setItem: () => { throw new Error("Quota"); } }, chat("one")));
});

test("delete clears all archived chats while retaining unrelated preferences and is idempotent", () => {
  const disk = storage();
  disk.setItem("other-preference", "keep");
  saveChat(disk, chat("one"));
  clearSavedChats(disk);
  assert.deepEqual(readSavedChats(disk), []);
  assert.equal(disk.getItem("other-preference"), "keep");
  clearSavedChats(disk);
  assert.deepEqual(readSavedChats(disk), []);
});

test("mixed text and voice turns are archived in their original order", () => {
  const history = [
    { question: "글 A", order: 0, status: "answered", answer: { answerId: "a", text: "답 A", sources: [] } },
    { question: "글 C", order: 4, status: "answered", answer: { answerId: "c", text: "답 C", sources: [] } },
  ];
  const voiceLines = [
    { role: "user", text: "음성 B", order: 1 },
    { role: "agent", text: "답 B", order: 2 },
  ];
  assert.deepEqual(mergeConversationTurns(history, voiceLines).map((turn) => turn.question), ["글 A", "음성 B", "글 C"]);
});

test("unanswered voice question before switching modes stays cancelled in its original order", () => {
  const history = [
    { question: "글 질문", order: 1, status: "answered", answer: { answerId: "a", text: "글 답변", sources: [] } },
  ];
  const voiceLines = [
    { role: "user", text: "첫 음성 질문", order: 0 },
    { role: "user", text: "새 음성 질문", order: 2 },
    { role: "agent", text: "새 음성 답변", order: 3 },
  ];
  assert.deepEqual(
    mergeConversationTurns(history, voiceLines).map((turn) => [turn.question, turn.status, turn.answer?.text ?? null]),
    [
      ["첫 음성 질문", "cancelled", null],
      ["글 질문", "answered", "글 답변"],
      ["새 음성 질문", "answered", "새 음성 답변"],
    ],
  );
});

test("saveChat aborts and rolls back if another tab clears history right before setItem", () => {
  const disk = storage();
  const racingStorage = {
    getItem: (key) => disk.getItem(key),
    removeItem: (key) => disk.removeItem(key),
    setItem(key, value) {
      if (key === CHAT_HISTORY_KEY) {
        // Simulate another tab completing deleteAllChats while paused right before setItem.
        disk.removeItem(CHAT_HISTORY_KEY);
        disk.setItem(CHAT_CLEAR_EVENT_KEY, "other-tab-clear");
      }
      disk.setItem(key, value);
    },
  };
  const saved = saveChat(racingStorage, chat("one"), { expectedClearToken: null });
  assert.deepEqual(saved, []);
  assert.deepEqual(readSavedChats(disk), []);
});

test('fallback rollback removes only the stale chat and keeps records saved after a clear', () => {
  const disk = storage();
  const racingStorage = {
    getItem: (key) => disk.getItem(key),
    removeItem: (key) => disk.removeItem(key),
    setItem(key, value) {
      disk.setItem(key, value);
      if (key === CHAT_HISTORY_KEY && !disk.getItem(CHAT_CLEAR_EVENT_KEY)) {
        disk.setItem(CHAT_CLEAR_EVENT_KEY, 'other-tab-clear');
        const next = JSON.parse(value);
        disk.setItem(CHAT_HISTORY_KEY, JSON.stringify([{ ...chat('newer'), turns: chat('newer').turns.slice(0, 1) }, ...next]));
      }
    },
  };
  saveChat(racingStorage, chat('stale'), { expectedClearToken: null });
  assert.deepEqual(readSavedChats(disk).map((item) => item.id), ['newer']);
});

test('runExclusive serializes tasks through the lock manager', async () => {
  let tail = Promise.resolve();
  const locks = { request: (name, callback) => { const run = tail.then(callback); tail = run.catch(() => {}); return run; } };
  const order = [];
  const first = runExclusive(async () => { order.push('a-start'); await new Promise((r) => setTimeout(r, 20)); order.push('a-end'); }, locks);
  const second = runExclusive(() => { order.push('b'); }, locks);
  await Promise.all([first, second]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b']);
  assert.equal(await runExclusive(() => 'direct', undefined), 'direct');
});
