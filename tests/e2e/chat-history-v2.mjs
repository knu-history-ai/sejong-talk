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
        if (this.name === "chats") writes += 1;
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
    assert.equal(result.changed.revision, result.first.revision + 1);
    assert.equal(result.changed.chats[0].id, "one");
    assert.equal(result.changed.chats[0].turns[0].answer.text, "real update");
    assert.match(result.invalidError, /invalid browser archive chat/);
    assert.deepEqual(result.afterInvalid, result.changed);
    assert.equal(result.newest.skipped, 2);
    assert.equal(result.newest.chats.length, 30);
    assert.equal(result.newest.revision, result.changed.revision + 30);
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
    assert.deepEqual(result.partial.chats, []);
    assert.notEqual(result.partial.generation, result.before.generation);
    const { legacyCleanupPending, ...committed } = result.partial;
    assert.equal(legacyCleanupPending, true);
    assert.deepEqual(result.reread, committed);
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

for (const version of [1, 2, 3]) test(`upgrading a populated v${version} database preserves rows and fences old opens`, async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async version => {
      let priorConnectionClosed = false;
      await new Promise((resolve, reject) => {
        const open = indexedDB.open(dbName, version);
        open.onerror = () => reject(open.error);
        open.onupgradeneeded = () => {
          open.result.createObjectStore("chats", { keyPath: "id" }).put(chat("already-archived"));
          open.result.createObjectStore("meta").put({ generation: "existing-generation", migrationSkipped: 0 }, "archive");
        };
        open.onsuccess = () => {
          const db = open.result;
          db.onversionchange = () => {
            db.close();
            priorConnectionClosed = true;
          };
          resolve();
        };
      });
      localStorage.setItem(legacy.CHAT_HISTORY_KEY, JSON.stringify([chat("do-not-import")]));
      const before = await archive.readArchive();
      const rejectedOld = await new Promise((resolve) => {
        const open = indexedDB.open(dbName, version);
        open.onerror = () => resolve(open.error.name);
        open.onsuccess = () => { open.result.close(); resolve(null); };
      });
      const unchanged = await archive.saveArchive(chat("already-archived", "2026-10-11T00:00:00Z"), before.generation);
      const changed = await archive.saveArchive({ ...chat("already-archived"), title: "changed" }, before.generation);
      const stale = await archive.saveArchive(chat("old-tab"), "wrong-generation");
      const missingExpectedGeneration = await archive.beginArchiveDeletion(undefined, null, "missing-generation");
      return { before, unchanged, changed, stale, missingExpectedGeneration, rejectedOld, priorConnectionClosed };
    }, version);
    assert.equal(result.priorConnectionClosed, true);
    assert.equal(result.rejectedOld, "VersionError");
    assert.equal(result.before.generation, "existing-generation");
    assert.equal(result.before.revision, 0);
    assert.deepEqual(result.before.pendingDeletions, []);
    assert.deepEqual(result.before.chats.map(({ id }) => id), ["already-archived"]);
    assert.deepEqual(result.unchanged, result.before);
    assert.equal(result.changed.revision, 1);
    assert.equal(result.changed.chats[0].title, "changed");
    assert.deepEqual(result.stale, result.changed);
    assert.deepEqual(result.missingExpectedGeneration, { ...result.changed, deletion: null });
  } finally { await page.close(); }
});

test("a delayed clear keeps only generations started after its confirmation", async () => {
  const page = await openTab();
  const other = await openTab(page.url());
  try {
    const original = await page.evaluate(async () => {
      const { generation } = await archive.readArchive();
      const before = await archive.reserveArchiveOrder();
      await archive.saveArchive(chat("unstamped", "2099-01-01T00:00:00Z"), generation);
      await archive.saveArchive(chat("earlier"), generation, before);
      return { generation, before, first: await archive.reserveArchiveOrder() };
    });
    const during = await other.evaluate(async ({ generation }) => {
      const order = await archive.reserveArchiveOrder();
      await archive.saveArchive(chat("saved-during-delay"), generation, order);
      return order;
    }, original);
    const cleared = await page.evaluate(({ generation, first }) => archive.beginArchiveDeletion(generation, null, "first", first), original);
    assert.equal(original.first.instanceId, during.instanceId);
    assert.ok(original.before.order < original.first.order && original.first.order < during.order);
    assert.equal(cleared.clearedThrough, original.first.order);
    assert.deepEqual(cleared.chats.map(({ id }) => id), ["saved-during-delay"]);
    const saved = await other.evaluate(async ({ generation, before, first }) => {
      await archive.saveArchive(chat("stale"), generation, before);
      await archive.saveArchive(chat("at-cutoff"), generation, first);
      return await archive.saveArchive(chat("live-during-delay"), generation, await archive.reserveArchiveOrder());
    }, original);
    assert.deepEqual(saved.chats.map(({ id }) => id).sort(), ["live-during-delay", "saved-during-delay"]);
    await page.evaluate(() => archive.finishArchiveLegacyDeletion("first"));
    const after = await other.evaluate(async ({ generation, during }) => {
      const current = await archive.readArchive();
      await archive.beginArchiveDeletion(current.generation, null, "second", await archive.reserveArchiveOrder());
      return await archive.saveArchive(chat("delayed-repeat"), generation, during);
    }, { ...original, during });
    assert.ok(after.clearedThrough > during.order);
    assert.deepEqual(after.chats, []);
  } finally { await Promise.all([page.close(), other.close()]); }
});

test("a surviving tab cannot save an old transcript after browser database recreation", async () => {
  const page = await openTab();
  const other = await openTab(page.url());
  try {
    const old = await page.evaluate(async () => {
      const { generation } = await archive.readArchive();
      let start;
      for (let index = 0; index < 5; index++) start = await archive.reserveArchiveOrder();
      return { generation, start };
    });
    const replacement = await other.evaluate(async () => {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(dbName);
        request.onsuccess = resolve;
        request.onerror = () => reject(request.error);
      });
      const { generation } = await archive.readArchive();
      const position = await archive.reserveArchiveOrder();
      await archive.beginArchiveDeletion(generation, null, "after-reset", position);
      return position;
    });
    assert.notEqual(replacement.instanceId, old.start.instanceId);
    assert.ok(old.start.order > replacement.order);
    const after = await page.evaluate(({ generation, start }) => archive.saveArchive(chat("old-open-tab"), generation, start), old);
    assert.deepEqual(after.chats, []);
    assert.equal(after.instanceId, replacement.instanceId);
  } finally { await Promise.all([page.close(), other.close()]); }
});

test("same-generation CAS commits one clear and tab reload resumes the same deletion intent", async () => {
  const page = await openTab();
  const other = await openTab(page.url());
  try {
    const before = await page.evaluate(async () => {
      localStorage.setItem(legacy.CHAT_HISTORY_KEY, JSON.stringify([chat("old")]));
      return archive.readArchive();
    });
    const attempt = (tab, id) => tab.evaluate(({ generation, id }) =>
      archive.beginArchiveDeletion(generation, { sessionId: id, generation: "server-generation" }, id),
    { generation: before.generation, id });
    const results = await Promise.all([attempt(page, "intent-a"), attempt(other, "intent-b")]);
    const winner = results.find(({ deletion }) => deletion !== null);
    const loser = results.find(({ deletion }) => deletion === null);
    assert.ok(winner && loser);
    assert.equal(winner.revision, before.revision + 1);
    assert.equal(loser.revision, winner.revision);
    assert.equal(loser.generation, winner.generation);
    assert.deepEqual(winner.chats, []);
    assert.deepEqual(winner.pendingDeletions, [winner.deletion]);
    assert.deepEqual(loser.pendingDeletions, winner.pendingDeletions);
    assert.equal(winner.deletion.target.sessionId, winner.deletion.id);
    assert.equal(winner.deletion.target.generation, "server-generation");
    assert.equal(winner.deletion.generation, winner.generation);
    assert.equal(winner.deletion.serverPending, true);
    assert.equal(winner.deletion.legacyPending, true);

    await other.reload();
    await other.addScriptTag({ content: fixture });
    const resumed = await other.evaluate(async ({ generation, id, previousGeneration }) => {
      const resumed = await archive.readArchive();
      const oldRaw = localStorage.getItem(legacy.CHAT_HISTORY_KEY) !== null;
      const stale = await archive.saveArchive(chat("stale"), previousGeneration);
      const saved = await archive.saveArchive(chat("fresh"), generation);
      const reused = await archive.beginArchiveDeletion(previousGeneration, null, id);
      const remove = Storage.prototype.removeItem;
      let failed = false;
      try {
        Storage.prototype.removeItem = function () { throw new Error("mirror unavailable"); };
        await archive.finishArchiveLegacyDeletion(id);
      } catch { failed = true; }
      finally { Storage.prototype.removeItem = remove; }
      return { oldRaw, resumed, stale, saved, reused, failed, afterFailure: await archive.readArchive() };
    }, { generation: winner.generation, id: winner.deletion.id, previousGeneration: before.generation });
    assert.equal(resumed.oldRaw, true);
    assert.deepEqual(resumed.resumed.pendingDeletions, [winner.deletion]);
    assert.deepEqual(resumed.stale, resumed.resumed);
    assert.deepEqual(resumed.reused.deletion, winner.deletion);
    assert.equal(resumed.reused.revision, resumed.saved.revision);
    assert.equal(resumed.failed, true);
    assert.deepEqual(resumed.afterFailure, resumed.saved);

    const id = winner.deletion.id;
    const finishServer = (tab) => tab.evaluate((id) => archive.finishArchiveServerDeletion(id), id);
    await Promise.all([finishServer(page), finishServer(other)]);
    const serverFinished = await other.evaluate(() => archive.readArchive());
    assert.equal(serverFinished.revision, resumed.saved.revision + 1);
    assert.deepEqual(serverFinished.pendingDeletions, [{ ...winner.deletion, serverPending: false }]);
    const finishLegacy = (tab) => tab.evaluate((id) => archive.finishArchiveLegacyDeletion(id), id);
    await Promise.all([finishLegacy(page), finishLegacy(other)]);
    const final = await page.evaluate(async ({ id, generation }) => ({
      state: await archive.readArchive(),
      retry: await archive.beginArchiveDeletion(generation, null, id),
      raw: localStorage.getItem(legacy.CHAT_HISTORY_KEY),
    }), { id, generation: before.generation });
    assert.deepEqual(final.state.pendingDeletions, []);
    assert.equal(final.state.revision, serverFinished.revision + 1);
    assert.equal(final.state.generation, winner.generation);
    assert.deepEqual(final.state.chats.map(({ id }) => id), ["fresh"]);
    assert.deepEqual(final.retry, { ...final.state, deletion: null });
    assert.equal(final.raw, null);
  } finally { await Promise.all([page.close(), other.close()]); }
});

test("new clears supersede older mirror work and preserve records under an intervening legacy marker", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const before = await archive.readArchive();
      const first = await archive.beginArchiveDeletion(before.generation, { sessionId: "server", generation: "bound" }, "first");
      const latest = await archive.beginArchiveDeletion(first.generation, null, "latest");
      const marker = "v2:external-legacy-clear";
      const key = legacy.CHAT_ITEM_PREFIX + "revision/revived";
      localStorage.setItem(legacy.CHAT_CLEAR_EVENT_KEY, marker);
      const raw = JSON.stringify({ ...chat("revived"), clearToken: marker });
      localStorage.setItem(key, raw);
      const saved = await archive.saveArchive(chat("current"), latest.generation);
      await archive.finishArchiveLegacyDeletion("first");
      const unchanged = await archive.readArchive();
      await archive.finishArchiveLegacyDeletion("latest");
      return {
        first, latest, saved, unchanged, after: await archive.readArchive(),
        marker: localStorage.getItem(legacy.CHAT_CLEAR_EVENT_KEY),
        preserved: localStorage.getItem(key) === raw,
      };
    });
    const serverOnly = { ...result.first.deletion, legacyPending: false };
    assert.deepEqual(result.latest.pendingDeletions, [serverOnly, result.latest.deletion]);
    assert.equal(result.latest.deletion.serverPending, false);
    assert.deepEqual(result.unchanged, result.saved);
    assert.deepEqual(result.after.pendingDeletions, [serverOnly]);
    assert.deepEqual(result.after.chats.map(({ id }) => id), ["current"]);
    assert.equal(result.after.revision, result.saved.revision + 1);
    assert.equal(result.marker, "v2:external-legacy-clear");
    assert.equal(result.preserved, true);
  } finally { await page.close(); }
});

for (const marker of [null, "v2:unverified-legacy-clear"]) test(`a recovered legacy mirror with an unknown clear marker stays intact (${marker})`, async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async (marker) => {
      const before = await archive.readArchive();
      const key = legacy.CHAT_ITEM_PREFIX + "unverified";
      const raw = JSON.stringify({ ...chat("unverified"), clearToken: marker });
      if (marker !== null) localStorage.setItem(legacy.CHAT_CLEAR_EVENT_KEY, marker);
      localStorage.setItem(key, raw);
      const read = Storage.prototype.getItem;
      let cleared;
      try {
        Storage.prototype.getItem = function (key) {
          if (key === legacy.CHAT_CLEAR_EVENT_KEY) throw new Error("storage blocked");
          return read.call(this, key);
        };
        cleared = await archive.beginArchiveDeletion(before.generation, null, "clear");
      } finally { Storage.prototype.getItem = read; }
      const deferred = await archive.finishArchiveLegacyDeletion("clear").then(() => false,
        error => error instanceof archive.LegacyArchiveMarkerUnverifiedError);
      return {
        cleared, deferred, current: await archive.readArchive(),
        preserved: localStorage.getItem(legacy.CHAT_CLEAR_EVENT_KEY) === marker && localStorage.getItem(key) === raw,
      };
    }, marker);
    assert.equal(result.deferred, true);
    assert.equal(result.preserved, true);
    assert.deepEqual(result.current.pendingDeletions, [result.cleared.deletion]);
  } finally { await page.close(); }
});

test("a recovered receipt can cross a clear of its predecessor but not a clear of itself", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const prepared = await archive.prepareArchiveForStart();
      try {
        await prepared.reserve("candidate");
        const first = await prepared.finalize("candidate", "previous");
        const clear = async (sessionId, id) => {
          const { generation } = await prepared.read();
          return archive.beginArchiveDeletion(generation, { sessionId, generation: id }, id, await archive.reserveArchiveOrder());
        };
        const oldClear = await clear("previous", "clear-old");
        const recovered = await prepared.finalize("candidate", "previous");
        const replay = await prepared.finalize("candidate", "previous");
        await clear("candidate", "clear-new");
        const deleted = await prepared.finalize("candidate", "previous");
        return { first, oldClear, recovered, replay, deleted };
      } finally { prepared.close(); }
    });
    assert.ok(result.oldClear.clearedThrough > result.first.position.order);
    assert.ok(result.recovered.position.order > result.oldClear.clearedThrough);
    assert.deepEqual(result.replay.position, result.recovered.position);
    assert.equal(result.deleted, null);
  } finally { await page.close(); }
});
