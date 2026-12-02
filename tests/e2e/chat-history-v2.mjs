import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import ts from "typescript";
import { chromiumRuntime } from "../helpers/browser-audio.mjs";

const BASE_PATH = "/team-preview-archive-test";
const files = {
  "../../lib/app-scope": "lib/app-scope.ts",
  "../../lib/browser-uuid": "lib/browser-uuid.ts",
  "./chat-history": "features/chat/chat-history.ts",
  "./chat-history-v2": "features/chat/chat-history-v2.ts",
};
const factories = await Promise.all(Object.entries(files).map(async ([name, path]) => {
  const text = await readFile(new URL("../../src/" + path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return JSON.stringify(name) + ": (exports, require) => {\n" + compiled + "\n}";
}));
const fixture = `(() => {
  const process = { env: { NEXT_PUBLIC_SEJONG_BASE_PATH: ${JSON.stringify(BASE_PATH)} } };
  const factories = { ${factories.join(",\n")} };
  const loaded = {};
  const require = (name) => loaded[name] ?? (factories[name](loaded[name] = {}, require), loaded[name]);
  const { appStorageKey } = require("../../lib/app-scope");
  window.archive = require("./chat-history-v2");
  window.legacy = require("./chat-history");
  window.dbName = appStorageKey("sejong-chat-archive-v2");
  window.chat = (id, savedAt = "2026-10-10T00:00:00Z") => ({
    id, title: id, savedAt, sample: true, turns: [{ question: id, answer: null, status: "cancelled" }],
  });
})();`;

let browser;
let context;
let originNumber = 0;
before(async () => {
  const chromium = await chromiumRuntime();
  const executablePath = process.env.SEJONG_BROWSER_EXECUTABLE_PATH;
  const args = process.env.SEJONG_BROWSER_SINGLE_PROCESS === "1"
    ? ["--single-process", "--in-process-gpu", "--disable-gpu"] : [];
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: "chrome" }), args, headless: true });
  context = await browser.newContext();
  await context.route("https://*.archive.test/**", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
});
after(async () => browser?.close());

async function openTab(origin = `https://page${++originNumber}.archive.test/`) {
  const page = await context.newPage();
  await page.goto(origin);
  await page.addScriptTag({ content: fixture });
  return page;
}

for (const [marker, expected] of [
  [null, ["aggregate", "null-tag", "revision"]],
  ["1e8a0000-1111-4222-8333-0123456789ab", ["aggregate", "matching", "revision"]],
  ["v2:old-clear", ["matching"]],
]) {
  test(`migrates valid active legacy records once under marker ${marker}`, async () => {
    const page = await openTab();
    try {
      const result = await page.evaluate(async (marker) => {
        const { CHAT_CLEAR_EVENT_KEY: clearKey, CHAT_HISTORY_KEY: aggregateKey, CHAT_ITEM_PREFIX: item } = window.legacy;
        if (marker !== null) localStorage.setItem(clearKey, marker);
        localStorage.setItem(aggregateKey, JSON.stringify([chat("aggregate"), null, { ...chat("null-tag"), clearToken: null }]));
        localStorage.setItem(item + "revision/old", JSON.stringify(chat("revision")));
        localStorage.setItem(item + "other", JSON.stringify({ ...chat("other"), clearToken: "old-other-marker" }));
        if (marker !== null) {
          localStorage.setItem(item + "matching", JSON.stringify({ ...chat("matching"), clearToken: marker }));
          localStorage.setItem(item + "revision/matching", JSON.stringify({
            ...chat("matching", "2026-10-12T00:00:00Z"), clearToken: marker, title: "newer revision",
          }));
        }
        localStorage.setItem(item + "broken", "invalid-json");
        const raw = JSON.stringify(Object.entries(localStorage));
        const [one, two] = await Promise.all([archive.readArchive(), archive.readArchive()]);
        const preserved = raw === JSON.stringify(Object.entries(localStorage));
        localStorage.setItem(item + "late", JSON.stringify({ ...chat("late"), clearToken: marker }));
        const after = await archive.readArchive();
        return { one, two, after, preserved, names: (await indexedDB.databases()).map(({ name }) => name) };
      }, marker);

      assert.deepEqual(result.one.chats.map(({ id }) => id).sort(), expected);
      assert.equal(result.one.skipped, 2);
      assert.deepEqual(result.one, result.two);
      assert.deepEqual(result.one, result.after);
      assert.equal(result.preserved, true);
      assert.deepEqual(result.names, [`sejong-preview:${BASE_PATH}:sejong-chat-archive-v2`]);
      if (marker) assert.equal(result.one.chats[0].title, "newer revision");
    } finally { await page.close(); }
  });
}

test("failed migration rolls back IndexedDB writes and retains the legacy source for retry", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const raw = JSON.stringify([chat("preserved")]);
      localStorage.setItem(legacy.CHAT_HISTORY_KEY, raw);
      const put = IDBObjectStore.prototype.put;
      let failure;
      try {
        IDBObjectStore.prototype.put = function (...args) {
          if (this.name === "meta") throw new Error("forced migration failure");
          return put.apply(this, args);
        };
        await archive.readArchive();
      } catch (error) { failure = error.message; }
      finally { IDBObjectStore.prototype.put = put; }
      return {
        failure,
        preserved: localStorage.getItem(legacy.CHAT_HISTORY_KEY) === raw,
        retry: await archive.readArchive(),
      };
    });
    assert.equal(result.failure, "forced migration failure");
    assert.equal(result.preserved, true);
    assert.deepEqual(result.retry.chats.map(({ id }) => id), ["preserved"]);
  } finally { await page.close(); }
});

test("upsert ignores time and synthetic voice ID changes, saves real edits, and tolerates bad rows", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const { generation } = await archive.readArchive();
      const inspectStore = (mode, action) => new Promise((resolve, reject) => {
        const open = indexedDB.open(dbName);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const transaction = db.transaction("chats", mode);
          const request = action(transaction.objectStore("chats"));
          transaction.oncomplete = () => { db.close(); resolve(request.result); };
          transaction.onabort = () => { db.close(); reject(transaction.error); };
        };
      });
      await inspectStore("readwrite", (store) => store.put({ id: "bad", turns: [null] }));
      const corruptArray = chat("corrupt-array");
      corruptArray.turns.every = null;
      await inspectStore("readwrite", (store) => store.put(corruptArray));
      const initial = chat("one");
      initial.turns[0] = {
        question: "voice", status: "answered",
        answer: { answerId: "voice_first", text: "first", sources: [], personaVersion: "voice", contentVersion: "voice" },
      };
      const first = await archive.saveArchive(initial, generation);
      let writes = 0;
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        writes += 1;
        return put.apply(this, args);
      };
      try {
        const edited = { ...initial, savedAt: "2026-10-11T00:00:00Z" };
        edited.turns = [{ ...initial.turns[0], answer: { ...initial.turns[0].answer, answerId: "voice_second" } }];
        const unchanged = await archive.saveArchive(edited, generation);
        const unchangedWrites = writes;
        edited.turns[0].answer.text = "real update";
        const changed = await archive.saveArchive(edited, generation);
        const updateWrites = writes;
        let invalidError;
        try { await archive.saveArchive({ ...edited, turns: [null] }, generation); }
        catch (error) { invalidError = error.message; }
        const afterInvalid = await archive.readArchive();
        for (let i = 1; i <= 30; i++) {
          await archive.saveArchive(chat("fresh-" + i, new Date(Date.UTC(2026, 10, i)).toISOString()), generation);
        }
        return {
          first, unchanged, changed, unchangedWrites, updateWrites, invalidError, afterInvalid,
          newest: await archive.readArchive(), physicalRows: await inspectStore("readonly", (store) => store.count()),
        };
      } finally { IDBObjectStore.prototype.put = put; }
    });
    assert.equal(result.first.skipped, 2);
    assert.deepEqual(result.unchanged, result.first);
    assert.equal(result.unchangedWrites, 0);
    assert.equal(result.updateWrites, 1);
    assert.equal(result.changed.chats[0].id, "one");
    assert.equal(result.changed.chats[0].turns[0].answer.text, "real update");
    assert.match(result.invalidError, /invalid browser archive chat/);
    assert.deepEqual(result.afterInvalid, result.changed);
    assert.equal(result.newest.skipped, 2);
    assert.equal(result.newest.chats.length, 30);
    assert.equal(result.physicalRows, 32); // Thirty healthy rows plus the independently corrupt rows.
    assert.equal(result.newest.chats[0].id, "fresh-30");
    assert.ok(result.newest.chats.every(({ id }) => id.startsWith("fresh-")));
  } finally { await page.close(); }
});

test("clear rotates the generation, removes rollback data, and rejects delayed saves from another tab", async () => {
  const page = await openTab();
  const other = await openTab(page.url());
  try {
    const before = await page.evaluate(async () => {
      localStorage.setItem(legacy.CHAT_HISTORY_KEY, JSON.stringify([chat("legacy")]));
      localStorage.setItem("unrelated-preference", "keep");
      return archive.readArchive();
    });
    const [cleared] = await Promise.all([
      page.evaluate(() => archive.clearArchive()),
      other.evaluate((generation) => archive.saveArchive(chat("racing"), generation), before.generation),
    ]);
    assert.notEqual(cleared.generation, before.generation);
    assert.deepEqual(cleared.chats, []);
    const after = await other.evaluate(async (oldGeneration) => {
      const rejected = await archive.saveArchive(chat("delayed"), oldGeneration);
      const marker = localStorage.getItem(legacy.CHAT_CLEAR_EVENT_KEY);
      const rollback = legacy.readSavedChats(localStorage);
      localStorage.setItem(legacy.CHAT_ITEM_PREFIX + "after-clear", JSON.stringify({ ...chat("late-legacy"), clearToken: marker }));
      const untouched = localStorage.getItem("unrelated-preference");
      const reread = await archive.readArchive();
      const accepted = await archive.saveArchive(chat("new-generation"), reread.generation);
      return { rejected, marker, rollback, untouched, reread, accepted };
    }, before.generation);
    assert.deepEqual(after.rejected, cleared);
    assert.deepEqual(after.reread, cleared);
    assert.equal(after.marker, "v2:" + cleared.generation);
    assert.deepEqual(after.rollback, []);
    assert.equal(after.untouched, "keep");
    assert.deepEqual(after.accepted.chats.map(({ id }) => id), ["new-generation"]);
  } finally { await Promise.all([page.close(), other.close()]); }
});

test("an explicit clear before first read blocks migration and removes old raw records", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      localStorage.setItem(legacy.CHAT_HISTORY_KEY, JSON.stringify([chat("legacy")]));
      const cleared = await archive.clearArchive();
      localStorage.setItem(legacy.CHAT_HISTORY_KEY, JSON.stringify([chat("replayed")]));
      return { cleared, reread: await archive.readArchive() };
    });
    assert.deepEqual(result.cleared.chats, []);
    assert.deepEqual(result.reread, result.cleared);
  } finally { await page.close(); }
});

test("clear reports its committed result and lets the caller retry failed legacy cleanup", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      localStorage.setItem(legacy.CHAT_HISTORY_KEY, JSON.stringify([chat("old")]));
      const before = await archive.readArchive();
      const remove = Storage.prototype.removeItem;
      let partial;
      try {
        Storage.prototype.removeItem = function () { throw new Error("test localStorage failure"); };
        partial = await archive.clearArchive();
      } finally { Storage.prototype.removeItem = remove; }
      const reread = await archive.readArchive();
      const rawPreserved = localStorage.getItem(legacy.CHAT_HISTORY_KEY) !== null;
      const delayed = await archive.saveArchive(chat("delayed"), before.generation);
      const retried = await archive.clearArchive();
      return { before, partial, reread, rawPreserved, delayed, retried, legacyRaw: localStorage.getItem(legacy.CHAT_HISTORY_KEY) };
    });
    assert.equal(result.partial.legacyCleanupPending, true);
    assert.deepEqual(result.partial.chats, []);
    assert.notEqual(result.partial.generation, result.before.generation);
    assert.deepEqual(result.reread, { chats: [], generation: result.partial.generation, skipped: 0 });
    assert.deepEqual(result.delayed, result.reread);
    assert.equal(result.rawPreserved, true);
    assert.equal(result.retried.legacyCleanupPending, undefined);
    assert.equal(result.legacyRaw, null);
  } finally { await page.close(); }
});

test("a failed IndexedDB clear keeps both the archived chats and the legacy rollback data", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const raw = JSON.stringify([chat("old")]);
      localStorage.setItem(legacy.CHAT_HISTORY_KEY, raw);
      const before = await archive.readArchive();
      const put = IDBObjectStore.prototype.put;
      let failure;
      try {
        IDBObjectStore.prototype.put = function (...args) {
          if (this.name === "meta") throw new Error("forced clear failure");
          return put.apply(this, args);
        };
        await archive.clearArchive();
      } catch (error) { failure = error.message; }
      finally { IDBObjectStore.prototype.put = put; }
      return {
        failure, before, after: await archive.readArchive(),
        preserved: localStorage.getItem(legacy.CHAT_HISTORY_KEY) === raw,
      };
    });
    assert.equal(result.failure, "forced clear failure");
    assert.deepEqual(result.after, result.before);
    assert.equal(result.preserved, true);
  } finally { await page.close(); }
});
