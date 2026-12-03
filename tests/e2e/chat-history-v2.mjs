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
          // Abort after migration has queued the rows and the initial order.
          if (this.name === "meta" && args[1] === "archive") throw new Error("forced migration failure");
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

for (const version of [1, 2, 3, 4]) test(`upgrading a populated v${version} database preserves rows and fences old opens`, async () => {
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

test("a server-confirmed successor reserved before its predecessor finalized recovers exactly once", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const starts = await archive.prepareArchiveForStart();
      try {
        await starts.reserve("A");
        const candidate = await starts.reserve("B");
        await starts.reserve("unrelated");
        const target = await starts.finalize("A");
        const click = await archive.reserveArchiveOrder();
        const clear = await archive.beginArchiveDeletion(target.archiveGeneration,
          { sessionId: "A", generation: "server-A" }, "delete-A", click, target.position);
        const wrong = await starts.finalize("unrelated", "other");
        const wrongVisible = archive.successorCutoff(clear, candidate.position, "A", "B", "unrelated-generation");
        const recovered = await starts.finalize("B", "A");
        const replay = await starts.finalize("B", "A");
        const clearedTarget = await starts.finalize("A", "A");
        await archive.beginArchiveDeletion(clear.generation, { sessionId: "other", generation: "server-other" },
          "delete-other", await archive.reserveArchiveOrder());
        const staleGeneration = await starts.finalize("unrelated", "other");
        return { candidate, target, click, clearedTarget, wrong, wrongVisible, recovered, replay, staleGeneration, clear };
      } finally { starts.close(); }
    });
    assert.ok(result.candidate.position.order < result.target.position.order);
    assert.ok(result.target.position.order < result.click.order);
    assert.ok(result.recovered.position.order > result.click.order);
    assert.equal(result.recovered.archiveGeneration, result.clear.generation);
    assert.deepEqual(result.replay.position, result.recovered.position);
    assert.equal(result.wrong, null);
    assert.equal(result.wrongVisible, undefined);
    assert.equal(result.clearedTarget, null);
    assert.equal(result.staleGeneration, null);
  } finally { await page.close(); }
});

test("a delayed scoped clear trims shared rows at the click and stale snapshots cannot undo it", async () => {
  const page = await openTab();
  const other = await openTab(page.url());
  try {
    const state = await page.evaluate(async () => {
      const starts = await archive.prepareArchiveForStart();
      try {
        await starts.reserve("target");
        await starts.reserve("shared");
        const target = await starts.finalize("target");
        const successor = await starts.finalize("shared", "target");
        const click = await archive.reserveArchiveOrder();
        return { target, successor, click };
      } finally { starts.close(); }
    });
    const turn = (id, stamp, status = "answered") => ({
      turnId: id, order: 1, requestId: id + "-request", observedArchiveOrder: stamp,
      question: id, status, answer: status === "answered" ? { text: id + " answer", sources: [] } : null,
    });
    const row = (id, turns) => ({
      id, title: turns[0].question, turns, savedAt: "2026-12-02T03:00:00Z", sample: false, previousSessionId: "target",
    });
    const save = (tab, chat, reservation) => tab.evaluate(({ chat, reservation }) =>
      archive.saveArchive(chat, reservation.archiveGeneration, reservation.position), { chat, reservation });
    const old = turn("before click", state.click.order - 1);
    const loading = turn("same turn", state.click.order, "loading");
    const completed = turn("same turn", state.click.order);
    const second = turn("another tab", state.click.order);
    const generation = state.successor.archiveGeneration;
    const lateTarget = await other.evaluate(() => archive.reserveArchiveOrder());
    await save(other, row("target", [second]), { archiveGeneration: generation, position: lateTarget });
    const pending = await save(other, row("shared", [old, loading]), state.successor);
    assert.equal(pending.chats.find(chat => chat.id === "shared").turns[1].status, "loading");
    const clear = await page.evaluate(({ target, click }) =>
      archive.beginArchiveDeletion(target.archiveGeneration, { generation: "server-target", sessionId: "target" },
        "click", click, target.position), state);
    assert.deepEqual(clear.chats.map(chat => chat.id), ["shared"]);
    assert.deepEqual(clear.chats[0].turns, [loading]);
    const recovered = await other.evaluate(async () => {
      const starts = await archive.prepareArchiveForStart();
      try { return await starts.finalize("shared", "target"); }
      finally { starts.close(); }
    });
    await Promise.all([
      save(page, row("shared", [old, completed]), state.successor),
      save(other, row("shared", [second]), recovered),
    ]);
    const beforeReplay = await page.evaluate(() => archive.readArchive());
    await save(other, row("shared", [old, loading]), recovered);
    await save(page, row("target", [completed]), { archiveGeneration: generation, position: lateTarget });
    await save(page, row("shared", [turn("invalid generation", state.click.order)]),
      { ...recovered, archiveGeneration: "different-generation" });
    await save(page, row("shared", [turn("invalid instance", state.click.order)]),
      { ...recovered, position: { ...recovered.position, instanceId: "retired-database" } });
    await page.evaluate(async ({ click, target }) => {
      await archive.finishArchiveServerDeletion("click");
      await archive.finishArchiveLegacyDeletion("click");
      const current = await archive.readArchive();
      const repeat = await archive.beginArchiveDeletion(current.generation, { sessionId: "target", generation: "server-target" },
        "click", click, target.position);
      if (repeat.deletion || repeat.generation !== current.generation) throw Error("replayed a finished click");
    }, state);
    await other.reload();
    await other.addScriptTag({ content: fixture });
    const final = await other.evaluate(() => archive.readArchive());
    assert.equal(beforeReplay.revision + 2, final.revision); // Only receipt cleanup wrote metadata.
    assert.deepEqual(final.chats.map(chat => chat.id), ["shared"]);
    assert.deepEqual(final.chats[0].turns, [completed, second]);
    assert.equal(final.chats[0].title, completed.question);
  } finally { await Promise.all([page.close(), other.close()]); }
});

test("a reserved deletion keeps its target and first click across abort, reload, and completion", async () => {
  const page = await openTab();
  try {
    const intent = await page.evaluate(async () => {
      const { generation } = await archive.readArchive();
      const target = { sessionId: "old", generation: "server-old" };
      const start = await archive.reserveArchiveOrder();
      const args = [generation, target, "delete-id", start];
      const click = await archive.reserveArchiveDeletion(...args);
      const next = await archive.reserveArchiveOrder();
      await archive.saveArchive(chat("post-click"), generation, next);
      const put = IDBObjectStore.prototype.put;
      let failure;
      try {
        IDBObjectStore.prototype.put = function(value, key) {
          if (this.name === "meta" && key === "archive") throw Error("archive commit failed");
          return put.apply(this, arguments);
        };
        await archive.beginArchiveDeletion(generation, target, "delete-id", click, start);
      } catch (error) { failure = error.message; }
      finally { IDBObjectStore.prototype.put = put; }
      return { args, click, next, failure, afterAbort: await archive.readArchive() };
    });
    assert.equal(intent.failure, "archive commit failed");
    assert.equal(intent.afterAbort.generation, intent.args[0]);
    await page.reload();
    await page.addScriptTag({ content: fixture });
    const result = await page.evaluate(async ({ args, next, click }) => {
      const [gen, target, id, start] = args;
      const restored = await archive.readReservedArchiveDeletion(id);
      const replay = await archive.reserveArchiveDeletion(...args);
      let rejectedScope = 0;
      for (const [wrongTarget, wrongStart] of [[{ ...target, generation: "different" }, start], [target, next]]) {
        try { await archive.reserveArchiveDeletion(gen, wrongTarget, id, wrongStart); }
        catch { rejectedScope++; }
      }
      let rejectedClick = false;
      try { await archive.beginArchiveDeletion(gen, target, id, next, start); }
      catch { rejectedClick = true; }
      const cancelled = await archive.reserveArchiveDeletion(gen, null, "cancelled");
      await archive.abandonArchiveDeletion(gen, "cancelled");
      const lateCancel = await archive.beginArchiveDeletion(gen, null, "cancelled", cancelled);
      const loser = await archive.reserveArchiveDeletion(gen, null, "competing");
      const cleared = await archive.beginArchiveDeletion(gen, target, id, replay, start);
      await archive.finishArchiveLegacyDeletion(id);
      await archive.finishArchiveServerDeletion(id);
      const replayCompleted = await archive.reserveArchiveDeletion(...args);
      const alreadyDone = await archive.beginArchiveDeletion(gen, target, id, click, start);
      const lost = await archive.beginArchiveDeletion(gen, null, "competing", loser);
      return { restored, replay, rejectedScope, rejectedClick, lateCancel, cleared, replayCompleted, alreadyDone, lost,
        completed: await archive.readReservedArchiveDeletion(id), cancelled: await archive.readReservedArchiveDeletion("cancelled") };
    }, intent);
    assert.deepEqual(result.restored, { expectedGeneration: intent.args[0], target: intent.args[1], id: intent.args[2],
      targetStart: intent.args[3], position: intent.click });
    assert.equal(result.completed, null);
    assert.equal(result.cancelled, null);
    assert.deepEqual(result.replay, intent.click);
    assert.equal(result.rejectedScope, 2);
    assert.equal(result.rejectedClick, true);
    assert.equal(result.lateCancel.deletion, null);
    assert.equal(result.lateCancel.generation, intent.args[0]);
    assert.equal(result.cleared.clearedThrough, intent.click.order);
    assert.deepEqual(result.cleared.chats.map(chat => chat.id), ["post-click"]);
    assert.deepEqual(result.replayCompleted, intent.click);
    assert.equal(result.alreadyDone.deletion, null);
    assert.deepEqual(result.lost, result.alreadyDone);
  } finally { await page.close(); }
});

test("a confirmed successor missing two clears can save from its original tab and recover after reload", async () => {
  const b = await openTab(), deleter = await openTab(b.url());
  try {
    const initial = await b.evaluate(async () => {
      const starts = await archive.prepareArchiveForStart();
      try {
        const confirm = async (id, parent) => {
          await starts.reserve(id);
          return starts.finalize(id, parent);
        };
        const a1 = await confirm("A1");
        const a2 = await confirm("A2", "A1");
        const active = await confirm("B", "A2");
        const unrelated = await confirm("unrelated", "other");
        const pending = await starts.reserve("pending");
        return { a1, a2, active, unrelated, pending };
      } finally { starts.close(); }
    });
    const clear = (sessionId, position) => deleter.evaluate(async ({ sessionId, position }) => {
      const { generation } = await archive.readArchive();
      const target = { sessionId, generation: "server-" + sessionId };
      const id = "clear-" + sessionId;
      const click = await archive.reserveArchiveDeletion(generation, target, id, position);
      return archive.beginArchiveDeletion(generation, target, id, click, position);
    }, { sessionId, position });
    const first = await clear("A2", initial.a2.position);
    const last = await clear("A1", initial.a1.position);
    assert.deepEqual(last.survivingStarts.filter(entry => entry.sessionId === "B"),
      [{ sessionId: "B", order: initial.active.position.order, generation: initial.active.archiveGeneration }]);
    assert.ok(first.deletion && last.deletion && last.clearedThrough > first.clearedThrough);
    // No snapshot, save or finalize in B between the two commits.
    const result = await b.evaluate(async ({ initial, first, last }) => {
      const save = (id, owner, orders) => archive.saveArchive({
        ...chat(id), previousSessionId: "A2", turns: orders.map(order => ({
          turnId: id + "-" + order, question: id + " " + order, observedArchiveOrder: order,
          answer: null, status: "cancelled",
        })),
      }, owner.archiveGeneration, owner.position);
      const orders = [first.clearedThrough - 1, first.clearedThrough, last.clearedThrough];
      await save("B", initial.active, orders);
      await save("A2", initial.a2, orders);
      await save("unrelated", initial.unrelated, orders);
      await save("pending", initial.pending, orders);
      await save("wrong-row", initial.active, orders);
      await save("B", { ...initial.active, archiveGeneration: "unknown" }, [last.clearedThrough + 1]);
      await save("B", { ...initial.active, position: { ...initial.active.position, instanceId: "retired" } }, [last.clearedThrough + 2]);
      const final = await archive.readArchive();
      const boundary = (owner, id) => archive.archiveSessionBoundary(final, owner.archiveGeneration, owner.position, id, "A2");
      return { chats: final.chats, b: boundary(initial.active, "B"), target: boundary(initial.a2, "A2"),
        unrelated: boundary(initial.unrelated, "unrelated"), wrongRow: boundary(initial.active, "wrong-row") };
    }, { initial, first, last });
    assert.deepEqual(result.chats.map(row => [row.id, row.turns.map(t => t.observedArchiveOrder)]),
      [["B", [last.clearedThrough]]]);
    assert.deepEqual(result.b, { kind: "trim", through: last.clearedThrough });
    for (const access of [result.target, result.unrelated, result.wrongRow]) assert.deepEqual(access, { kind: "expired" });
    await b.reload();
    await b.addScriptTag({ content: fixture });
    const recovered = await b.evaluate(async () => {
      const starts = await archive.prepareArchiveForStart();
      try {
        const before = await starts.existing("B");
        return { rows: (await starts.read()).chats, before, b: await starts.finalize("B", "A2"), a2: await starts.finalize("A2", "A1"),
          unrelated: await starts.finalize("unrelated", "other"), pending: await starts.finalize("pending", "A1") };
      } finally { starts.close(); }
    });
    assert.deepEqual(recovered.rows, result.chats);
    assert.equal(recovered.before.archiveGeneration, last.generation);
    assert.equal(recovered.b?.archiveGeneration, last.generation);
    assert.equal(recovered.a2, null);
    assert.equal(recovered.unrelated, null);
    assert.equal(recovered.pending, null);
  } finally { await Promise.all([b.close(), deleter.close()]); }
});

test("a start confirmed after the reserved click survives even without a known predecessor", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const starts = await archive.prepareArchiveForStart();
      try {
        await starts.reserve("old");
        const old = await starts.finalize("old");
        await starts.reserve("in-flight");
        const target = { sessionId: "old", generation: "server-old" };
        const gen = old.archiveGeneration;
        const click = await archive.reserveArchiveDeletion(gen, target, "slow", old.position);
        const active = await starts.finalize("in-flight");
        const row = { ...chat("in-flight"), turns: [{ ...chat("post-click").turns[0], turnId: "post", observedArchiveOrder: active.position.order }] };
        await archive.saveArchive(row, active.archiveGeneration, active.position);
        const clean = await archive.beginArchiveDeletion(gen, target, "slow", click, old.position);
        const access = archive.archiveSessionBoundary(clean, gen, active.position, "in-flight");
        const published = await starts.finalize("in-flight");
        const replay = await starts.finalize("in-flight");
        return { active, click, clean, access, published, replay };
      } finally { starts.close(); }
    });
    assert.ok(result.active.position.order > result.click.order);
    assert.deepEqual(result.clean.chats.map(row => row.id), ["in-flight"]);
    assert.deepEqual(result.access, { kind: "active" });
    assert.equal(result.published.archiveGeneration, result.clean.generation);
    assert.deepEqual(result.replay.position, result.published.position);
  } finally { await page.close(); }
});

test("34 confirmed transitions preserve ancestry after the 32-entry start cache evicts the middle", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const starts = await archive.prepareArchiveForStart();
      try {
        await starts.reserve("root");
        await starts.finalize("root");
        await starts.reserve("A");
        const target = await starts.finalize("A", "root");
        await starts.reserve("sibling");
        const sibling = await starts.finalize("sibling", "root");
        let parent = "A", active;
        for (let n = 1; n <= 34; n++) {
          const session = "successor-" + n;
          await starts.reserve(session);
          active = await starts.finalize(session, parent);
          parent = session;
        }
        // A later publication in a different chain must not gain ancestry from its archive ordinal.
        await starts.reserve("other");
        const unrelated = await starts.finalize("other");
        const oldest = await starts.existing("A"), middle = await starts.existing("successor-1");
        const binding = { sessionId: "A", generation: "server-A" };
        const click = await archive.reserveArchiveDeletion(target.archiveGeneration, binding, "clear-A", target.position);
        const clear = await archive.beginArchiveDeletion(target.archiveGeneration, binding, "clear-A", click, target.position);
        const access = archive.archiveSessionBoundary(clear, active.archiveGeneration, active.position, parent);
        const otherAccess = archive.archiveSessionBoundary(clear, unrelated.archiveGeneration, unrelated.position, "other");
        const saved = await archive.saveArchive({ ...chat(parent), turns: [
          { ...chat("old").turns[0], turnId: "old", observedArchiveOrder: click.order - 1 },
          { ...chat("new").turns[0], turnId: "new", observedArchiveOrder: click.order },
        ] }, active.archiveGeneration, active.position);
        const recovered = await starts.finalize(parent, "successor-33");
        const nextTarget = { sessionId: "sibling", generation: "server-sibling" };
        const nextClick = await archive.reserveArchiveDeletion(clear.generation, nextTarget, "clear-sibling", sibling.position);
        const otherClear = await archive.beginArchiveDeletion(clear.generation, nextTarget, "clear-sibling", nextClick, sibling.position);
        const branchAccess = archive.archiveSessionBoundary(otherClear, active.archiveGeneration, active.position, parent);
        return { oldest, middle, through: click.order, access, otherAccess, branchAccess, saved, recovered };
      } finally { starts.close(); }
    });
    assert.equal(result.oldest, null);
    assert.equal(result.middle, null);
    assert.deepEqual(result.access, { kind: "trim", through: result.through });
    assert.deepEqual(result.otherAccess, { kind: "expired" });
    assert.deepEqual(result.branchAccess, { kind: "expired" });
    assert.deepEqual(result.saved.chats.map(row => row.turns.map(turn => turn.question)), [["new"]]);
    assert.equal(result.recovered?.archiveGeneration, result.saved.generation);
  } finally { await page.close(); }
});

test("an authentic v4 cutoff recovers the server-confirmed direct successor but not its target", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const pos = order => ({ instanceId: "original-database", order });
      await new Promise((resolve, reject) => {
        const open = indexedDB.open(dbName, 4);
        open.onerror = () => reject(open.error);
        open.onupgradeneeded = () => {
          open.result.createObjectStore("chats", { keyPath: "id" });
          const meta = open.result.createObjectStore("meta");
          meta.put({ generation: "after", migrationSkipped: 0, revision: 1, pendingDeletions: [] }, "archive");
          meta.put(pos(6), "operation-order");
          meta.put({ generation: "after", position: pos(6), targetSessionId: "A", targetStart: pos(5) }, "clear-cutoff");
          meta.put([
            { sessionId: "B", archiveGeneration: "before", position: pos(4) },
            { sessionId: "A", archiveGeneration: "before", position: pos(5), confirmed: true },
            { sessionId: "retired", archiveGeneration: "older", position: { instanceId: "retired-db", order: 2 } },
          ], "accepted-start-positions");
        };
        open.onsuccess = () => { open.result.close(); resolve(); };
      });
      const starts = await archive.prepareArchiveForStart();
      try {
        const existing = await starts.existing("B");
        const wrong = await starts.finalize("B", "other");
        const target = await starts.finalize("A", "A");
        const retired = await starts.finalize("retired", "A");
        const recovered = await starts.finalize("B", "A");
        const replay = await starts.finalize("B", "A");
        return { existing, wrong, target, retired, recovered, replay };
      } finally { starts.close(); }
    });
    assert.equal(result.existing.position.order, 4);
    assert.equal(result.wrong, null);
    assert.equal(result.target, null);
    assert.equal(result.retired, null);
    assert.equal(result.recovered?.archiveGeneration, "after");
    assert.ok(result.recovered.position.order > 6);
    assert.deepEqual(result.recovered.position, result.replay.position);
  } finally { await page.close(); }
});

test("an archived successor evicted from the start cache retains only post-click turns", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const starts = await archive.prepareArchiveForStart();
      try {
        async function publish(sessionId, previousSessionId) {
          await starts.reserve(sessionId);
          return starts.finalize(sessionId, previousSessionId);
        }
        const target = await publish("A");
        await publish("middle", "A");
        const saved = await publish("saved", "middle");
        const originalGeneration = saved.archiveGeneration;
        const binding = { sessionId: "A", generation: "server-A" };
        const click = await archive.reserveArchiveDeletion(originalGeneration, binding, "click", target.position);
        function turn(question, order) {
          return { question, turnId: question, observedArchiveOrder: order, status: "answered",
            answer: { text: question + " answer", sources: [] } };
        }
        const turns = [turn("before", saved.position.order), turn("after", click.order)];
        const row = { ...chat("saved"), title: "before", previousSessionId: "middle", turns };
        await archive.saveArchive(row, originalGeneration, saved.position);
        let parent = "saved";
        for (let index = 0; index < 32; index++) {
          const id = "empty-" + index;
          await publish(id, parent);
          parent = id;
        }
        const evicted = await starts.existing("saved");
        const cleared = await archive.beginArchiveDeletion(originalGeneration, binding, "click", click, target.position);
        // Preserving an already saved row must not authorize new writes from its retired owner.
        const replay = await archive.saveArchive({ ...row, turns: [...turns, turn("late", click.order)] },
          originalGeneration, saved.position);
        return { evicted, cleared: cleared.chats, replay: replay.chats };
      } finally { starts.close(); }
    });
    assert.equal(result.evicted, null);
    assert.deepEqual(result.cleared.map(row => [row.title, row.turns.map(turn => turn.question)]), [["after", ["after"]]]);
    assert.deepEqual(result.replay, result.cleared);
  } finally { await page.close(); }
});

for (const failureMode of ["synchronous", "asynchronous"]) {
  test(`a readable existing archive remains available when writing its first order is refused (${failureMode})`, async () => {
    const page = await openTab();
    try {
      const result = await page.evaluate(async failureMode => {
        const read = request => new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const oldRow = chat("before-this-commit");
        const first = indexedDB.open(dbName, 5);
        first.onupgradeneeded = () => {
          first.result.createObjectStore("chats", { keyPath: "id" }).put(oldRow);
          first.result.createObjectStore("meta").put({
            generation: crypto.randomUUID(), migrationSkipped: 0, revision: 0, pendingDeletions: [],
          }, "archive");
        };
        const old = await read(first);
        old.close();
        const put = IDBObjectStore.prototype.put;
        let denied = 0;
        let listing;
        let instanceDuringQuota;
        try {
          IDBObjectStore.prototype.put = function(value, key) {
            if (this.name === "meta" && key === "operation-order") {
              denied += 1;
              const quota = new DOMException("Simulated storage quota exhaustion", "QuotaExceededError");
              if (failureMode === "synchronous") throw quota;
              const transaction = this.transaction;
              const request = put.call(this, value, key);
              request.addEventListener("success", () => {
                // Exercise delivery through transaction.error rather than a thrown put().
                Object.defineProperty(transaction, "error", { value: quota });
                transaction.abort();
              });
              return request;
            }
            return put.call(this, value, key);
          };
          try {
            const snapshot = await archive.readArchive();
            listing = { rows: snapshot.chats.map(({ id }) => id) };
            instanceDuringQuota = snapshot.instanceId;
          }
          catch (error) { listing = { error: error.name }; }
        } finally { IDBObjectStore.prototype.put = put; }
        const db = await read(indexedDB.open(dbName));
        const stored = await read(db.transaction("chats").objectStore("chats").get(oldRow.id));
        db.close();
        const reopened = await archive.readArchive();
        return { listing, denied, stored, instanceDuringQuota, rowAfterRecovery: reopened.chats[0], instanceAfterRecovery: reopened.instanceId };
      }, failureMode);
      assert.deepEqual(result.rowAfterRecovery, result.stored);
      assert.equal(result.denied, 1);
      assert.equal(result.instanceDuringQuota, undefined);
      assert.ok(result.instanceAfterRecovery);
      assert.deepEqual(result.listing, { rows: ["before-this-commit"] });
    } finally { await page.close(); }
  });
}

test("quota during initial migration preserves the cause and the legacy copy", async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const key = legacy.CHAT_HISTORY_KEY;
      const value = JSON.stringify([chat("preserved-during-quota")]);
      localStorage.setItem(key, value);
      const put = IDBObjectStore.prototype.put;
      let errorName;
      try {
        IDBObjectStore.prototype.put = function (row, key) {
          if (this.name === "meta" && key === "archive") throw new DOMException("Storage full", "QuotaExceededError");
          return put.call(this, row, key);
        };
        try { await archive.readArchive(); }
        catch (error) { errorName = error.name; }
      } finally { IDBObjectStore.prototype.put = put; }
      const rawPreserved = localStorage.getItem(key) === value;
      const reopened = await archive.readArchive();
      return { errorName, rawPreserved, rows: reopened.chats.map(({ id }) => id) };
    });
    assert.deepEqual(result, { errorName: "QuotaExceededError", rawPreserved: true, rows: ["preserved-during-quota"] });
  } finally { await page.close(); }
});

test("a delayed read failure cannot move a received turn past a later delete reservation", { timeout: 15000 }, async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const { generation } = await archive.readArchive();
      const before = await archive.reserveArchiveOrder();
      const get = IDBObjectStore.prototype.get;
      const aborted = Promise.withResolvers();
      const release = Promise.withResolvers();
      IDBObjectStore.prototype.get = function (key) {
        const request = get.call(this, key);
        if (this.name === "meta" && key === "operation-order") {
          IDBObjectStore.prototype.get = get;
          const tx = this.transaction;
          request.addEventListener("success", () => {
            const onabort = tx.onabort;
            tx.onabort = event => {
              aborted.resolve();
              void release.promise.then(() => onabort.call(tx, event));
            };
            tx.abort();
          });
        }
        return request;
      };
      try {
        const received = archive.observeReceivedTurnOrder();
        await aborted.promise;
        const deletion = await archive.reserveArchiveDeletion(generation, null, "later-clear");
        release.resolve();
        return { before, deletion, received: await received };
      } finally {
        IDBObjectStore.prototype.get = get;
        release.resolve();
      }
    });
    assert.ok(result.deletion.order > result.before.order);
    assert.deepEqual(result.received, result.before);
  } finally { await page.close(); }
});

test("a received turn retries one recoverable request error in the same readonly transaction", { timeout: 15000 }, async () => {
  const page = await openTab();
  try {
    const result = await page.evaluate(async () => {
      const before = await archive.reserveArchiveOrder();
      const get = IDBObjectStore.prototype.get;
      const transactions = [];
      let cancelled = false;
      IDBObjectStore.prototype.get = function (key) {
        const request = get.call(this, key);
        if (this.name !== "meta" || key !== "operation-order") return request;
        transactions.push(this.transaction);
        if (transactions.length === 1) {
          // Deliver a cancelable request error while the native readonly transaction is active.
          request.addEventListener("success", success => {
            success.stopImmediatePropagation();
            const error = new Event("error", { bubbles: true, cancelable: true });
            cancelled = !request.dispatchEvent(error);
            if (!cancelled) this.transaction.abort();
          }, { once: true });
        }
        return request;
      };
      try {
        const received = await archive.observeReceivedTurnOrder();
        return { before, received, cancelled, attempts: transactions.length,
          same: transactions[0] === transactions[1], mode: transactions[0]?.mode };
      } finally { IDBObjectStore.prototype.get = get; }
    });
    assert.equal(result.cancelled, true);
    assert.equal(result.attempts, 2);
    assert.equal(result.same, true);
    assert.equal(result.mode, "readonly");
    assert.deepEqual(result.received, result.before);
  } finally { await page.close(); }
});

for (const commitSecond of [false, true]) {
  test(`an early received-turn abort ${commitSecond ? "cannot promote a previous generation's marker" : "recovers only the completed cutoff across a later reservation"}`, { timeout: 15000 }, async () => {
    const page = await openTab();
    try {
      const result = await page.evaluate(async commitSecond => {
        const { generation } = await archive.readArchive();
        const first = await archive.reserveArchiveDeletion(generation, null, "first");
        const snapshot = await archive.beginArchiveDeletion(generation, null, "first", first);
        await archive.finishArchiveLegacyDeletion("first");
        const markerAtDelivery = localStorage.getItem(legacy.CHAT_CLEAR_EVENT_KEY);
        const get = IDBObjectStore.prototype.get;
        const failureDelivered = Promise.withResolvers();
        const release = Promise.withResolvers();
        let requestFailure, sawSuccess = false;
        IDBObjectStore.prototype.get = function (key) {
          const request = get.call(this, key);
          if (this.name !== "meta" || key !== "operation-order") return request;
          IDBObjectStore.prototype.get = get;
          const tx = this.transaction;
          request.addEventListener("success", () => { sawSuccess = true; });
          // Abort before IndexedDB can deliver a result. Delay both failure callbacks,
          // leaving the database free to reserve or commit the next deletion.
          request.addEventListener("error", event => {
            requestFailure = request.error.name;
            const handler = request.onerror;
            request.onerror = null;
            void release.promise.then(() => handler?.call(request, event));
          }, { once: true });
          tx.addEventListener("abort", event => {
            const handler = tx.onabort;
            tx.onabort = null;
            failureDelivered.resolve();
            void release.promise.then(() => handler?.call(tx, event));
          }, { once: true });
          tx.abort();
          return request;
        };
        try {
          const received = archive.observeReceivedTurnOrder();
          await failureDelivered.promise;
          const second = await archive.reserveArchiveDeletion(snapshot.generation, null, "second");
          if (commitSecond) {
            await archive.beginArchiveDeletion(snapshot.generation, null, "second", second);
            await archive.finishArchiveLegacyDeletion("second");
          }
          const markerAtRecovery = localStorage.getItem(legacy.CHAT_CLEAR_EVENT_KEY);
          release.resolve();
          return { first, second, generation: snapshot.generation, markerAtDelivery, markerAtRecovery,
            requestFailure, sawSuccess, received: await received };
        } finally {
          release.resolve();
          IDBObjectStore.prototype.get = get;
        }
      }, commitSecond);
      assert.equal(result.requestFailure, "AbortError");
      assert.equal(result.sawSuccess, false);
      assert.equal(result.markerAtDelivery, "v2:" + result.generation);
      assert.equal(result.markerAtDelivery !== result.markerAtRecovery, commitSecond);
      assert.ok(result.second.order > result.first.order);
      assert.deepEqual(result.received, commitSecond ? undefined : {
        instanceId: result.first.instanceId, order: result.first.order,
      });
    } finally { await page.close(); }
  });
}
