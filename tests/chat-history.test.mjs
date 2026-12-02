import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load-ts.mjs";
const { readSavedChats, saveChat, clearSavedChats, clearAllSavedChats, mergeConversationTurns, CHAT_HISTORY_KEY, CHAT_ITEM_PREFIX, CHAT_CLEAR_EVENT_KEY } = loadTs("src/features/chat/chat-history.ts");
function storage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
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
    get length() { return disk.length; },
    key: (index) => disk.key(index),
    getItem: (key) => disk.getItem(key),
    removeItem: (key) => disk.removeItem(key),
    setItem(key, value) {
      if (key.startsWith(CHAT_ITEM_PREFIX)) {
        // Simulate another tab completing deleteAllChats while paused right before setItem.
        clearSavedChats(disk);
        disk.setItem(CHAT_CLEAR_EVENT_KEY, "other-tab-clear");
      }
      disk.setItem(key, value);
    },
  };
  const saved = saveChat(racingStorage, chat("one"), { expectedClearToken: null });
  assert.deepEqual(saved, []);
  assert.deepEqual(readSavedChats(disk), []);
});

test("paused saveChat does not erase newer chat saved after clear or resurrect deleted old chat", () => {
  const disk = storage();
  saveChat(disk, chat("old"));
  const racingStorage = {
    get length() { return disk.length; },
    key: (index) => disk.key(index),
    getItem: (key) => disk.getItem(key),
    removeItem: (key) => disk.removeItem(key),
    setItem(key, value) {
      if (key === `${CHAT_ITEM_PREFIX}stale`) {
        // Simulate Tab B clearing "old" and saving "newer" while Tab A is paused right before setItem.
        clearSavedChats(disk);
        disk.setItem(CHAT_CLEAR_EVENT_KEY, "other-tab-clear");
        saveChat(disk, chat("newer"), { expectedClearToken: "other-tab-clear" });
      }
      disk.setItem(key, value);
    },
  };
  const saved = saveChat(racingStorage, chat("stale"), { expectedClearToken: null });
  assert.deepEqual(saved.map((item) => item.id), ["newer"]);
  assert.deepEqual(readSavedChats(disk).map((item) => item.id), ["newer"]);
});

function limitedStorage(maxKeys) {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem(key, value) {
      if (!values.has(key) && values.size >= maxKeys) throw new Error("QuotaExceededError");
      values.set(key, String(value));
    },
    removeItem: (key) => values.delete(key),
  };
}

test("delete-all still records the clear marker when storage is full, so a late save cannot resurrect the old chat", () => {
  const disk = limitedStorage(3);
  saveChat(disk, chat("saved-by-b"));
  disk.setItem("filler-1", "x");
  disk.setItem("filler-2", "x");
  assert.throws(() => disk.setItem(CHAT_CLEAR_EVENT_KEY, "probe"), /Quota/);

  clearAllSavedChats(disk, "clear-1");
  assert.equal(disk.getItem(CHAT_CLEAR_EVENT_KEY), "clear-1");
  assert.deepEqual(readSavedChats(disk), []);

  // Tab A still holds the pre-delete epoch (marker was null) and tries to save late.
  assert.deepEqual(saveChat(disk, chat("voice-from-a"), { expectedClearToken: null }), []);
  assert.deepEqual(readSavedChats(disk), []);
});

test("delete-all reports failure when the clear marker cannot be written even after freeing space", () => {
  const disk = storage();
  saveChat(disk, chat("one"));
  const broken = {
    get length() { return disk.length; },
    key: (index) => disk.key(index),
    getItem: (key) => disk.getItem(key),
    removeItem: (key) => disk.removeItem(key),
    setItem(key, value) {
      if (key === CHAT_CLEAR_EVENT_KEY) throw new Error("QuotaExceededError");
      disk.setItem(key, value);
    },
  };
  assert.throws(() => clearAllSavedChats(broken, "clear-1"), /Quota/);
});

test("a chat written under an older clear marker is never listed, even while it still sits in storage", () => {
  const disk = storage();
  saveChat(disk, chat("stale-from-a"), { expectedClearToken: null });
  assert.deepEqual(readSavedChats(disk).map((item) => item.id), ["stale-from-a"]);
  disk.setItem(CHAT_CLEAR_EVENT_KEY, "clear-1");
  assert.deepEqual(readSavedChats(disk), []);
  saveChat(disk, chat("new-from-b"), { expectedClearToken: "clear-1" });
  assert.deepEqual(readSavedChats(disk).map((item) => item.id), ["new-from-b"]);
});

test("a list opened between a stale write and its cleanup never shows the deleted chat", () => {
  const disk = storage();
  let listedDuringRace = null;
  const racing = {
    get length() { return disk.length; },
    key: (index) => disk.key(index),
    getItem: (key) => disk.getItem(key),
    removeItem: (key) => disk.removeItem(key),
    setItem(key, value) {
      if (key === `${CHAT_ITEM_PREFIX}stale`) {
        // Tab B deletes everything and saves a new chat while tab A is paused before its write.
        clearAllSavedChats(disk, "clear-1");
        saveChat(disk, chat("newer"), { expectedClearToken: "clear-1" });
        disk.setItem(key, value);
        // Tab B opens the list right now: the stale item is physically present but must not be listed.
        listedDuringRace = readSavedChats(disk).map((item) => item.id);
        return;
      }
      disk.setItem(key, value);
    },
  };
  saveChat(racing, chat("stale"), { expectedClearToken: null });
  assert.deepEqual(listedDuringRace, ["newer"]);
  assert.deepEqual(readSavedChats(disk).map((item) => item.id), ["newer"]);
  assert.equal(disk.getItem(`${CHAT_ITEM_PREFIX}stale`), null);
});

test("an item saved without a clearToken by an older-version tab is hidden once a clear marker exists", () => {
  const disk = storage();
  saveChat(disk, chat("from-old-tab"));
  assert.deepEqual(readSavedChats(disk).map((item) => item.id), ["from-old-tab"]);

  disk.setItem(CHAT_CLEAR_EVENT_KEY, "clear-1");
  assert.deepEqual(readSavedChats(disk), []);

  // Older tab writes a new item without clearToken while a newer tab already cleared.
  saveChat(disk, chat("late-from-old-tab"));
  assert.deepEqual(readSavedChats(disk), []);
});
