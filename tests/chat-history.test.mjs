import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load-ts.mjs";
const { readSavedChats, saveChat, clearSavedChats, clearAllSavedChats, mergeConversationTurns, CHAT_HISTORY_KEY, CHAT_ITEM_PREFIX, CHAT_CLEAR_EVENT_KEY, MAX_SAVED_CHATS } = loadTs("src/features/chat/chat-history.ts");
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
function legacyChat(id) {
  const saved = chat(id);
  return { ...saved, turns: [saved.turns[0]] };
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

test("mixed writers in the same v2 generation physically retain only the newest thirty items", () => {
  const disk = storage();
  const clearToken = clearAllSavedChats(disk, "mixed");
  for (let i = 0; i < MAX_SAVED_CHATS; i++) {
    const saved = { ...legacyChat(`old-${i}`), clearToken };
    disk.setItem(`${CHAT_ITEM_PREFIX}${saved.id}`, JSON.stringify(saved));
  }
  for (let i = 0; i < MAX_SAVED_CHATS; i++) {
    saveChat(disk, { ...chat(`new-${i}`), savedAt: "2026-10-08T00:00:00Z" }, { expectedClearToken: clearToken });
  }

  const storedKeys = Array.from({ length: disk.length }, (_, i) => disk.key(i))
    .filter((key) => key.startsWith(CHAT_ITEM_PREFIX));
  assert.equal(storedKeys.length, MAX_SAVED_CHATS);
  assert.deepEqual(readSavedChats(disk).map((item) => item.id),
    Array.from({ length: MAX_SAVED_CHATS }, (_, i) => `new-${MAX_SAVED_CHATS - 1 - i}`));
});

test("retention removes all copies of evicted IDs and keeps the newest copy of a retained ID", () => {
  const disk = storage();
  const clearToken = clearAllSavedChats(disk, "duplicates");
  saveChat(disk, chat("evicted"));
  saveChat(disk, { ...chat("retained"), title: "older copy" });
  disk.setItem(`${CHAT_ITEM_PREFIX}evicted`, JSON.stringify({ ...legacyChat("evicted"), clearToken }));
  const newest = { ...legacyChat("retained"), title: "newest copy", savedAt: "2026-10-10T00:00:00Z", clearToken };
  disk.setItem(`${CHAT_ITEM_PREFIX}retained`, JSON.stringify(newest));
  for (let i = 0; i < MAX_SAVED_CHATS + 3; i++) {
    const saved = { ...legacyChat(`overflow-${i}`), savedAt: "2026-10-08T00:00:00Z", clearToken };
    disk.setItem(`${CHAT_ITEM_PREFIX}${saved.id}`, JSON.stringify(saved));
  }

  const result = saveChat(disk, { ...chat("new"), savedAt: "2026-10-09T00:00:00Z" });
  assert.equal(disk.length, MAX_SAVED_CHATS + 1); // Includes the clear marker.
  assert.deepEqual(result[0], newest);
  assert.deepEqual(readSavedChats(disk), result);
  assert.equal(disk.getItem(`${CHAT_ITEM_PREFIX}evicted`), null);
  assert.equal(disk.getItem(`${CHAT_ITEM_PREFIX}retained`), JSON.stringify(newest));
});

test("retention counts a compatible write made while the current tab is saving", () => {
  const disk = storage();
  const clearToken = clearAllSavedChats(disk, "concurrent");
  for (let i = 0; i < MAX_SAVED_CHATS; i++) saveChat(disk, chat(`existing-${i}`));
  const concurrent = { ...legacyChat("other-tab"), savedAt: "2026-10-08T00:00:00Z", clearToken };
  const racing = {
    ...disk,
    get length() { return disk.length; },
    setItem(key, value) {
      disk.setItem(`${CHAT_ITEM_PREFIX}${concurrent.id}`, JSON.stringify(concurrent));
      disk.setItem(key, value);
    },
  };

  const result = saveChat(racing, { ...chat("current-tab"), savedAt: "2026-10-09T00:00:00Z" });
  assert.equal(disk.length, MAX_SAVED_CHATS + 1);
  assert.deepEqual(result.slice(0, 2).map((item) => item.id), ["current-tab", "other-tab"]);
  assert.deepEqual(readSavedChats(disk), result);
});

test("v2 saves can replace a record from the previous per-ID layout", () => {
  const disk = storage();
  const clearToken = clearAllSavedChats(disk, "previous-layout");
  const previous = { ...legacyChat("shared-id"), clearToken };
  const previousKey = `${CHAT_ITEM_PREFIX}${encodeURIComponent(clearToken)}/${previous.id}`;
  disk.setItem(previousKey, JSON.stringify(previous));
  assert.deepEqual(readSavedChats(disk), [previous]);

  saveChat(disk, { ...chat(previous.id), title: "updated", savedAt: "2026-10-08T00:00:00Z" });

  assert.equal(disk.getItem(previousKey), null);
  assert.equal(disk.length, 2); // The marker and one revision.
  assert.deepEqual(readSavedChats(disk).map(({ id, title }) => [id, title]), [[previous.id, "updated"]]);
});

for (const clearToken of [null, "legacy-clear-uuid", "v2:eviction-race"]) {
  test(`eviction keeps a simultaneous update with marker ${clearToken}`, () => {
    const disk = storage();
    if (clearToken !== null) disk.setItem(CHAT_CLEAR_EVENT_KEY, clearToken);
    const previousKey = `${CHAT_ITEM_PREFIX}shared-id`;
    disk.setItem(previousKey, JSON.stringify({ ...legacyChat("shared-id"), clearToken }));
    for (let i = 0; i < MAX_SAVED_CHATS - 1; i++) {
      saveChat(disk, { ...chat(`existing-${i}`), savedAt: "2026-10-08T00:00:00Z" });
    }
    const update = { ...chat("shared-id"), title: "saved by the other tab", savedAt: "2026-10-10T00:00:00Z" };
    let interleaved = false;
    const racing = {
      ...disk,
      get length() { return disk.length; },
      removeItem(key) {
        if (key === previousKey) {
          interleaved = true;
          // Tab A has checked the old value. Tab B updates the same chat before A deletes that key.
          assert.equal(saveChat(disk, update, { expectedClearToken: clearToken })[0].title, update.title);
        }
        disk.removeItem(key);
      },
    };

    saveChat(racing, { ...chat("current-tab"), savedAt: "2026-10-09T00:00:00Z" });

    assert.equal(interleaved, true);
    assert.equal(disk.getItem(previousKey), null);
    const saved = readSavedChats(disk);
    assert.deepEqual(saved.slice(0, 2).map(({ id, title }) => [id, title]),
      [[update.id, update.title], ["current-tab", chat("current-tab").title]]);
    assert.equal(saved.length, MAX_SAVED_CHATS);
    assert.equal(disk.length, MAX_SAVED_CHATS + Number(clearToken !== null));
  });
}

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
      if (key.startsWith(CHAT_ITEM_PREFIX)) {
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

  const clearToken = clearAllSavedChats(disk, "clear-1");
  assert.equal(disk.getItem(CHAT_CLEAR_EVENT_KEY), clearToken);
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
  let staleKey = null;
  const racing = {
    get length() { return disk.length; },
    key: (index) => disk.key(index),
    getItem: (key) => disk.getItem(key),
    removeItem: (key) => disk.removeItem(key),
    setItem(key, value) {
      if (key.startsWith(CHAT_ITEM_PREFIX)) {
        staleKey = key;
        // Tab B deletes everything and saves a new chat while tab A is paused before its write.
        const clearToken = clearAllSavedChats(disk, "clear-1");
        saveChat(disk, { ...chat("stale"), title: "Saved after the clear" }, { expectedClearToken: clearToken });
        disk.setItem(key, value);
        // Tab B opens the list right now: the stale item is physically present but must not be listed.
        listedDuringRace = readSavedChats(disk).map((item) => item.title);
        return;
      }
      disk.setItem(key, value);
    },
  };
  saveChat(racing, chat("stale"), { expectedClearToken: null });
  assert.deepEqual(listedDuringRace, ["Saved after the clear"]);
  assert.deepEqual(readSavedChats(disk).map((item) => item.title), ["Saved after the clear"]);
  assert.ok(staleKey);
  assert.equal(disk.getItem(staleKey), null);
});

test("upgrading with an existing UUID marker preserves untagged legacy saves and matching tagged saves", () => {
  const disk = storage();
  const legacyToken = "1e8a0000-1111-4222-8333-0123456789ab";
  disk.setItem(CHAT_CLEAR_EVENT_KEY, legacyToken);
  disk.setItem(CHAT_HISTORY_KEY, JSON.stringify([legacyChat("old-array")]));
  disk.setItem(`${CHAT_ITEM_PREFIX}old-item`, JSON.stringify(legacyChat("old-item")));
  disk.setItem(`${CHAT_ITEM_PREFIX}old-array`, JSON.stringify({ ...legacyChat("old-array"), clearToken: null }));
  saveChat(disk, chat("tagged-item"), { expectedClearToken: legacyToken });

  assert.deepEqual(readSavedChats(disk).map((item) => item.id), ["tagged-item", "old-item", "old-array"]);
  assert.equal(disk.getItem(CHAT_CLEAR_EVENT_KEY), legacyToken);
});

test("a versioned clear hides untagged writes from old tabs before their rollback, regardless of savedAt", () => {
  const disk = storage();
  disk.setItem(CHAT_CLEAR_EVENT_KEY, "1e8a0000-1111-4222-8333-0123456789ab");
  disk.setItem(`${CHAT_ITEM_PREFIX}old-item`, JSON.stringify(legacyChat("old-item")));
  assert.equal(readSavedChats(disk)[0].id, "old-item");

  const clearToken = clearAllSavedChats(disk, "clear-1");
  saveChat(disk, chat("current"), { expectedClearToken: clearToken });
  // Simulate the old per-item writer paused just after setItem and an older array writer.
  const delayed = { ...legacyChat("delayed"), savedAt: "2099-01-01T00:00:00Z" };
  disk.setItem(`${CHAT_ITEM_PREFIX}delayed`, JSON.stringify(delayed));
  disk.setItem(CHAT_HISTORY_KEY, JSON.stringify([legacyChat("old-array")]));

  assert.deepEqual(readSavedChats(disk).map((item) => item.id), ["current"]);
});

test("delete sweeps old records and keeps a new save made just after the marker write", () => {
  const disk = storage();
  saveChat(disk, chat("old-item"));
  disk.setItem(CHAT_HISTORY_KEY, JSON.stringify([legacyChat("old-array")]));
  const racing = {
    ...disk,
    get length() { return disk.length; },
    setItem(key, value) {
      disk.setItem(key, value);
      if (key === CHAT_CLEAR_EVENT_KEY) {
        saveChat(disk, chat("current"));
        // A version that tags items but still stores them under the old per-ID key.
        disk.setItem(`${CHAT_ITEM_PREFIX}compatible`, JSON.stringify({ ...legacyChat("compatible"), clearToken: value }));
        disk.setItem(`${CHAT_ITEM_PREFIX}delayed`, JSON.stringify(legacyChat("delayed")));
      }
    },
  };

  assert.equal(clearAllSavedChats(racing, "clear-1"), disk.getItem(CHAT_CLEAR_EVENT_KEY));
  assert.deepEqual(readSavedChats(disk).map((item) => item.id), ["compatible", "current"]);
  assert.equal(disk.length, 3);
});

test("a read already scanning legacy records honors a versioned clear before it returns", () => {
  const disk = storage();
  disk.setItem(CHAT_HISTORY_KEY, JSON.stringify([legacyChat("old-array")]));
  const racing = {
    ...disk,
    getItem(key) {
      const value = disk.getItem(key);
      if (key === CHAT_HISTORY_KEY) clearAllSavedChats(disk, "clear-1");
      return value;
    },
  };
  assert.deepEqual(readSavedChats(racing), []);
});
