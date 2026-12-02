import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromiumRuntime } from "../helpers/browser-audio.mjs";

const prefix = "/sejong-review";
let app;
let browser;
let origin;
let address;
let directory;

before(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  directory = await mkdtemp(join(tmpdir(), "sejong-archive-ordering-"));
  for (const name of ["src", "data", "public", "package.json", "tsconfig.json", "next.config.ts", "postcss.config.mjs"]) {
    await cp(join(root, name), join(directory, name), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(directory, "node_modules"), "dir");
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  origin = "http://127.0.0.1:" + port;
  address = origin + prefix + "/realtime-poc?bargein=off";
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--webpack", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: directory,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, APP_ORIGIN: origin, NEXT_PUBLIC_SEJONG_BASE_PATH: prefix, NEXT_TELEMETRY_DISABLED: "1", REALTIME_POC_ENABLED: "1" },
  });
  let log = "";
  for (const stream of [app.stdout, app.stderr]) stream.on("data", data => { log = (log + data).slice(-5000); });
  let ready = false;
  for (let attempt = 0; !ready && attempt < 85 && app.exitCode === null; attempt++) {
    try { ready = (await fetch(address, { signal: AbortSignal.timeout(950) })).ok; } catch { /* Still starting. */ }
    if (!ready) await delay(250);
  }
  assert.ok(ready, log);
  const chromium = await chromiumRuntime();
  const executablePath = process.env.SEJONG_BROWSER_EXECUTABLE_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
});

after(async () => {
  try { await browser?.close(); }
  finally {
    try {
      if (app?.pid && app.exitCode === null && app.signalCode === null) {
        const stopped = once(app, "exit");
        process.kill(-app.pid, "SIGTERM");
        await stopped;
      }
    } finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  }
});

const button = (root, name) => root.getByRole("button", {name, exact:true});
const chat = page => page.getByRole("region", {name:"세종대왕과 이야기하기"});
const visibleArchive = page => page.getByRole("dialog", {name:"이전 대화", exact:true});
const isStart = reply => reply.url().endsWith(prefix + "/api/sessions") && reply.request().method() === "POST";
const isPreparation = reply => reply.url().endsWith(prefix + "/api/sessions/prepare") && reply.request().method() === "POST";
const api = (context, path, method="GET", {data, generation, sessionId}={}) => context.request.fetch(origin + prefix + path, {
  method, data,
  headers: { "Origin": origin, ...(generation ? {"X-Sejong-Generation":generation} : {}), ...(sessionId ? {"X-Sejong-Session-Id":sessionId} : {}) }
});

async function open(page) {
  await page.goto(address);
  await waitForHome(page);
}
async function waitForHome(page) {
  await page.waitForFunction(() => Array.from(document.querySelectorAll("button")).some(b =>
    b.textContent.trim() === "세종대왕 만나기" && Object.keys(b).some(k => k.startsWith("__reactProps$"))));
}
async function start(page) {
  await button(page,"세종대왕 만나기").click();
  await chat(page).waitFor();
}
async function ask(page, text="훈민정음은 왜 만들었나요?") {
  await page.getByRole("textbox", {name:"이어서 궁금한 점을 물어보세요"}).fill(text);
  await button(page,"질문 보내기").click();
  await page.getByText(/우리말이 중국말과 달라|백성의 삶을 더 편안하게/).first().waitFor();
}
async function goHome(page) {
  await button(page,"세종톡 소개 화면").click();
  await button(page,"보관하고 돌아가기").click();
  await button(page,"세종대왕 만나기").waitFor();
}
async function list(page) {
  await button(page,"이전 대화").click();
  return visibleArchive(page);
}
async function withContext(fn) {
  const context = await browser.newContext();
  context.setDefaultTimeout(9_000);
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype,"locks",{configurable:true,get:()=>undefined});
  });
  try { await fn(context); }
  finally {
    try {
      const state = await (await api(context,"/api/sessions/browser")).json();
      if (state.session) await api(context,"/api/sessions/current","DELETE",{generation:state.generation,sessionId:state.session.sessionId});
    } catch { /* Preserve the original test failure if a browser process stopped. */ }
    finally { await context.close().catch(() => {}); }
  }
}

test("an outdated tab cannot expire a newer conversation or change archived records", async () => {
  await withContext(async context => {
    const older = await context.newPage();
    await open(older);
    await start(older);
    await ask(older, "백성을 위해 어떤 일을 했나요?");
    await goHome(older);

    const newer = await context.newPage();
    await open(newer);
    await start(newer);
    await ask(newer);
    const before = await (await api(context, "/api/sessions/browser")).json();
    const archivedRows = () => newer.evaluate(async () => {
      const read = request => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const db = await read(indexedDB.open("sejong-preview:/sejong-review:sejong-chat-archive-v2"));
      try { return await read(db.transaction("chats").objectStore("chats").getAll()); }
      finally { db.close(); }
    });
    const original = await archivedRows();
    assert.equal(original.length, 1);
    assert.equal(original[0].turns[0].question, "백성을 위해 어떤 일을 했나요?");

    const rejection = await older.evaluate(async ({ prefix, generation }) => {
      // Send the original tab's request format without a start-version header.
      const reply = await fetch(prefix + "/api/sessions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sejong-Generation": generation,
          "X-Sejong-Start-Id": crypto.randomUUID(),
        },
        body: JSON.stringify({ characterId: "sejong" }),
      });
      return { status: reply.status, body: await reply.json() };
    }, { prefix, generation: before.generation });
    assert.equal(rejection.status, 409);
    assert.equal(rejection.body.code, "CLIENT_UPDATE_REQUIRED");
    assert.match(rejection.body.message, /이 탭을 새로고침해 주세요/);
    const after = await (await api(context, "/api/sessions/browser")).json();
    assert.equal(after.generation, before.generation);
    assert.equal(after.session.sessionId, before.session.sessionId);
    assert.deepEqual(await archivedRows(), original);
    await ask(newer, "백성을 위해 어떤 일을 했나요?");
    await newer.getByText(/백성의 삶을 더 편안하게/).waitFor();
    await goHome(newer);
    await newer.reload();
    await waitForHome(newer);
    await start(newer);
    const history = await list(newer);
    await history.getByRole("button").filter({ hasText: "백성을 위해 어떤 일을 했나요?" }).waitFor();
    await history.getByRole("button").filter({ hasText: "훈민정음은 왜 만들었나요?" }).click();
    await history.getByText("백성을 위해 어떤 일을 했나요?", { exact: true }).waitFor();
  });
});

async function holdNextArchiveOpen(page) {
  await page.evaluate(() => {
    const open = IDBFactory.prototype.open;
    const held = new Promise(resolve => { window.releaseArchiveDelete = resolve; });
    IDBFactory.prototype.open = function (name, ...args) {
      const request = open.call(this, name, ...args);
      if (name.endsWith(":sejong-chat-archive-v2")) {
        IDBFactory.prototype.open = open;
        Object.defineProperty(request, "onsuccess", {
          set(callback) {
            request.addEventListener("success", async event => {
              window.archiveDeleteIsHeld = true;
              await held;
              callback(event);
            });
          },
        });
      }
      return request;
    };
  });
}

async function overlapStartDelete(startFirst) {
  await withContext(async context => {
    const older = await context.newPage(), newer = await context.newPage();
    await Promise.all([open(older),open(newer)]);
    await start(older);
    await ask(older);
    await goHome(older);
    await start(older);
    const archive = await list(older);
    await archive.getByRole("button").filter({hasText:"훈민정음은 왜 만들었나요?"}).waitFor();
    await button(archive,"모든 대화 기록 삭제").click();
    const atServer = Promise.withResolvers(), releaseServer = Promise.withResolvers();
    const hold = async route => {
      atServer.resolve();
      await releaseServer.promise;
      await route.continue();
    };
    const stateBefore = await (await api(context,"/api/sessions/browser")).json();
    try {
      if (startFirst) {
        // B has captured A's generation but its request reaches the server after A deletes it.
        await newer.route("**/api/sessions",hold,{times:1});
        const result = newer.waitForResponse(isStart);
        await button(newer,"세종대왕 만나기").click();
        await atServer.promise;
        await button(archive,"모두 삭제하기").click();
        await button(older,"세종대왕 만나기").waitFor();
        const empty = await (await api(context,"/api/sessions/browser")).json();
        assert.equal(empty.session,null);
        assert.notEqual(empty.generation,stateBefore.generation);
        releaseServer.resolve();
        assert.equal((await result).status(),409);
        await button(newer,"세종대왕 만나기").waitFor();
        await start(newer);
      } else {
        // A deleted local storage, but its old server DELETE arrives after B's valid new start.
        await older.route("**/api/sessions/current",hold,{times:1});
        await button(archive,"모두 삭제하기").click();
        await atServer.promise;
        await start(newer);
        const replacement = (await (await api(context,"/api/sessions/browser")).json()).session;
        assert.notEqual(replacement.sessionId,stateBefore.session.sessionId);
        const deletion = older.waitForResponse(response=>response.url().endsWith("/api/sessions/current") && response.request().method()==="DELETE");
        releaseServer.resolve();
        assert.equal((await deletion).status(),409);
        await button(older,"세종대왕 만나기").waitFor();
        const current = await (await api(context,"/api/sessions/browser")).json();
        assert.equal(current.session.sessionId,replacement.sessionId);
      }
      await ask(newer,"백성을 위해 어떤 일을 했나요?");
      await goHome(newer);
      await start(newer);
      const history = await list(newer);
      await history.getByRole("button").filter({hasText:"백성을 위해 어떤 일을 했나요?"}).waitFor();
      assert.equal(await history.getByRole("button").filter({hasText:"훈민정음은 왜 만들었나요?"}).count(),0);
    } finally {
      releaseServer.resolve();
    }
  });
}

async function delayedArchiveNotice() {
  await withContext(async context => {
    const a=await context.newPage(), b=await context.newPage();
    await b.addInitScript(() => {
      window.holdAuditArchiveNotice = true;
      window.auditArchiveNotice = null;
      Object.defineProperty(window,"BroadcastChannel",{value:undefined,configurable:true});
      window.addEventListener("storage", event => {
        if (window.holdAuditArchiveNotice && event.key?.endsWith(":sejong-archive-change")) {
          window.auditArchiveNotice = {key:event.key,newValue:event.newValue};
          event.stopImmediatePropagation();
        }
      },true);
      window.addEventListener("focus", event => {
        if (window.holdAuditArchiveNotice) event.stopImmediatePropagation();
      },true);
    });
    await Promise.all([open(a),open(b)]);
    await start(a);
    await ask(a);
    const oldDrawer = await list(a);
    await button(oldDrawer,"모든 대화 기록 삭제").click();
    const startHeld=Promise.withResolvers(), startGo=Promise.withResolvers();
    const deleteHeld=Promise.withResolvers(), deleteGo=Promise.withResolvers();
    await b.route("**/api/sessions",async route=>{startHeld.resolve();await startGo.promise;await route.continue();},{times:1});
    await a.route("**/api/sessions/current",async route=>{deleteHeld.resolve();await deleteGo.promise;await route.continue();},{times:1});
    try {
      await button(b,"세종대왕 만나기").click();
      await startHeld.promise;
      await button(oldDrawer,"모두 삭제하기").click();
      await deleteHeld.promise;
      await b.waitForFunction(()=>window.auditArchiveNotice!==null);
      startGo.resolve();
      await chat(b).waitFor();
      const newer = await (await api(context,"/api/sessions/browser")).json();
      const lateDelete = a.waitForResponse(response=>response.url().endsWith("/api/sessions/current"));
      deleteGo.resolve();
      assert.equal((await lateDelete).status(),409);
      await ask(b,"백성을 위해 어떤 일을 했나요?");
      const question = chat(b).getByText("백성을 위해 어떤 일을 했나요?",{exact:true});
      assert.equal(await question.count(),1);
      await b.evaluate(()=>{
        window.holdAuditArchiveNotice=false;
        window.dispatchEvent(new StorageEvent("storage",window.auditArchiveNotice));
      });
      const current = await (await api(context,"/api/sessions/browser")).json();
      assert.equal(current.session.sessionId,newer.session.sessionId);
      await goHome(b);
      await start(b);
      const records = await list(b);
      await records.getByRole("button", { name: /백성을 위해 어떤 일을 했나요/ }).waitFor();
      assert.equal(await records.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).count(), 0);
    } finally {
      startGo.resolve();
      deleteGo.resolve();
    }
  });
}

async function retryArchiveDelete() {
  await withContext(async context => {
    const a=await context.newPage(), b=await context.newPage();
    await a.addInitScript(() => {
      Object.defineProperty(window,"BroadcastChannel",{value:undefined,configurable:true});
      window.addEventListener("storage", event => {
        if (event.key?.endsWith(":sejong-session-change")) event.stopImmediatePropagation();
      },true);
      window.addEventListener("focus", event => event.stopImmediatePropagation(),true);
    });
    await Promise.all([open(a),open(b)]);
    await start(a);
    await ask(a);
    const drawer = await list(a);
    await button(drawer,"모든 대화 기록 삭제").click();
    await a.route("**/api/sessions/current", async route => {
      assert.equal((await route.fetch()).status(), 200);
      await route.abort();
    }, { times: 1 });
    await button(drawer,"모두 삭제하기").click();
    await a.getByRole("alert").filter({ hasText: "남은 정리" }).waitFor();
    await a.reload();
    await waitForHome(a);
    await button(a, "삭제 마무리").waitFor();

    await start(b);
    await ask(b,"백성을 위해 어떤 일을 했나요?");
    await goHome(b);
    await start(b);
    const latest = await (await api(context,"/api/sessions/browser")).json();
    const history = await list(b);
    const record = history.getByRole("button").filter({hasText:"백성을 위해 어떤 일을 했나요?"});
    await record.waitFor();
    const retry = a.waitForResponse(response=>response.url().endsWith("/api/sessions/current")&&response.request().method()==="DELETE");
    await button(a, "삭제 마무리").click();
    assert.equal((await retry).status(),409);
    await button(a, "삭제 마무리").waitFor({ state: "hidden" });
    await button(a,"세종대왕 만나기").waitFor();
    const current = await (await api(context,"/api/sessions/browser")).json();
    assert.equal(current.session.sessionId,latest.session.sessionId);
    await open(b);
    await start(b);
    const records = await list(b);
    await records.getByRole("button", { name: /백성을 위해 어떤 일을 했나요/ }).waitFor();
    assert.equal(await records.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).count(), 0);
  });
}

async function obsoleteArchiveDoesNotReturn() {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    await a.addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", { value: undefined, configurable: true });
      window.addEventListener("storage", event => event.stopImmediatePropagation(), true);
      window.addEventListener("focus", event => event.stopImmediatePropagation(), true);
    });
    await Promise.all([open(a), open(b)]);
    await start(a);
    await ask(a);
    await start(b);

    const held = Promise.withResolvers(), release = Promise.withResolvers();
    await a.route("**/api/sessions/prepare", async route => {
      held.resolve();
      await release.promise;
      await route.continue();
    }, { times: 1 });

    try {
      await button(a, "새 대화").click();
      const staleStart = a.waitForResponse(isPreparation);
      await button(a, "새로 시작하기").click();
      await held.promise;

      const drawer = await list(b);
      await drawer.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).waitFor();
      await button(drawer, "모든 대화 기록 삭제").click();
      await button(drawer, "모두 삭제하기").click();
      await b.getByRole("alert").filter({ hasText: "모든 대화 기록을 삭제했어요" }).waitFor();
      release.resolve();
      assert.equal((await staleStart).status(), 409);
      const expired = a.getByRole("dialog", { name: "대화 시간이 만료되었어요" });
      await expired.waitFor();
      // Retry with both tab notifications suppressed. The archive must reject the old transcript itself.
      await button(expired, "새 대화 시작하기").click();
      await chat(a).getByText("훈민정음은 왜 만들었나요?", { exact: true }).waitFor({ state: "hidden" });
      await a.getByRole("textbox", { name: "이어서 궁금한 점을 물어보세요" }).waitFor();
      await ask(a, "백성을 위해 어떤 일을 했나요?");
      await goHome(a);
      await start(a);
      const records = await list(a);
      await records.getByRole("button", { name: /백성을 위해 어떤 일을 했나요/ }).waitFor();
      assert.equal(await records.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).count(), 0);
    } finally { release.resolve(); }
  });
}

async function resumeAcceptedStart() {
  await withContext(async context => {
    const page = await context.newPage();
    await open(page);
    await start(page);
    await ask(page);
    await goHome(page);

    await page.evaluate(() => {
      const replace = window.history.replaceState.bind(window.history);
      window.history.replaceState = (state, ...args) => {
        if (state?.["sejong-preview:/sejong-review:sejong-pending-preview-start"]) {
          throw new DOMException("injected history write failure", "SecurityError");
        }
        return replace(state, ...args);
      };
    });
    const created = Promise.withResolvers();
    let loseConfirmation = false;
    await page.route("**/api/sessions/prepare", async route => {
      if (!loseConfirmation) return route.continue();
      loseConfirmation = false;
      await route.abort();
    });
    await page.route("**/api/sessions", async route => {
      const response = await route.fetch();
      created.resolve(await response.json());
      loseConfirmation = true;
      await route.abort();
    }, { times: 1 });
    await button(page, "세종대왕 만나기").click();
    const first = await created.promise;
    assert.equal(first.status, "created");
    await page.getByRole("main").getByRole("alert").waitFor();
    const pending = await page.evaluate(() => ({
      history: window.history.state?.["sejong-preview:/sejong-review:sejong-pending-preview-start"],
      storage: JSON.parse(window.sessionStorage.getItem("sejong-preview:/sejong-review:sejong-pending-preview-start") ?? "null"),
    }));
    assert.equal(pending.history, undefined);
    assert.equal(typeof pending.storage.id, "string");
    await page.reload();
    await waitForHome(page);
    const repeated = page.waitForResponse(isPreparation);
    await start(page);
    const adopted = await (await repeated).json();
    assert.equal(adopted.sessionId, first.sessionId);
    assert.equal(adopted.generation, first.generation);
    assert.equal((await (await repeated).request().allHeaders())["x-sejong-start-id"], pending.storage.id);
    await (await list(page)).getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).waitFor();
  });
}

async function keepOtherSessionWhenArchiveFails() {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    await open(a);
    await open(b);
    await start(b);
    await ask(b);
    const session = await (await api(context, "/api/sessions/browser")).json();
    await a.evaluate(() => {
      const nativeOpen = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...args) {
        if (name.endsWith(":sejong-chat-archive-v2")) {
          throw new DOMException("injected archive open failure", "UnknownError");
        }
        return nativeOpen.call(this, name, ...args);
      };
    });
    let requests = 0;
    a.on("request", request => {
      if (request.method() === "POST" && request.url() === origin + prefix + "/api/sessions") requests++;
    });
    await button(a, "세종대왕 만나기").click();
    await a.getByRole("alert").filter({ hasText: "대화 기록을 읽지 못했어요" }).waitFor();
    assert.equal(requests, 0);
    const after = await (await api(context, "/api/sessions/browser")).json();
    assert.equal(after.session.sessionId, session.session.sessionId);
    assert.equal(after.generation, session.generation);
    await ask(b, "백성을 위해 어떤 일을 했나요?");
    await b.getByText(/백성의 삶을 더 편안하게/).waitFor();
    await goHome(b);
    await b.reload();
    await waitForHome(b);
    await start(b);
    const history = await list(b);
    await history.getByRole("button").filter({ hasText: "훈민정음은 왜 만들었나요?" }).click();
    await history.getByText("백성을 위해 어떤 일을 했나요?", { exact: true }).waitFor();
  });
}

async function keepCurrentDuringUnfinishedPreparation(fault) {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    await a.addInitScript(() => {
      const open = IDBFactory.prototype.open;
      window.previewConnections = [];
      IDBFactory.prototype.open = function (name, ...args) {
        const request = open.call(this, name, ...args);
        if (name.endsWith(":sejong-chat-archive-v2")) {
          request.addEventListener("success", () => window.previewConnections.push(request.result));
        }
        return request;
      };
    });
    await open(a);
    await open(b);
    await start(b);
    await ask(b, "백성을 위해 어떤 일을 했나요?");
    await goHome(b);
    await start(b);
    await ask(b);
    const before = await (await api(context, "/api/sessions/browser")).json();
    let commits = 0;
    a.on("request", request => {
      if (request.method() === "POST" && request.url() === origin + prefix + "/api/sessions") commits++;
    });
    await a.route("**/api/sessions/prepare", async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).status, "prepared");
      if (fault === "connection") {
        await a.evaluate(() => {
          for (const db of window.previewConnections) db.close();
        });
        await route.fulfill({ response });
      } else await route.abort();
    }, { times: 1 });
    await button(a, "세종대왕 만나기").click();
    await a.getByRole("main").getByRole("alert").waitFor();
    assert.equal(commits, 0);
    const same = await (await api(context, "/api/sessions/browser")).json();
    assert.equal(same.session.sessionId, before.session.sessionId);
    assert.equal(same.generation, before.generation);
    await ask(b, "백성을 위해 어떤 일을 했나요?");
    await b.getByText(/백성의 삶을 더 편안하게/).waitFor();
    await goHome(b);
    await b.reload();
    await waitForHome(b);
    await start(b);
    const records = await list(b);
    await records.getByRole("button").filter({ hasText: "백성을 위해 어떤 일을 했나요?" }).waitFor();
    await records.getByRole("button").filter({ hasText: "훈민정음은 왜 만들었나요?" }).click();
    await records.getByText("백성을 위해 어떤 일을 했나요?", { exact: true }).waitFor();
  });
}

async function delayedStartCannotReplaceNewerConversation() {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    await a.addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", { value: undefined, configurable: true });
      window.addEventListener("storage", event => {
        if (event.key?.endsWith(":sejong-session-change")) event.stopImmediatePropagation();
      }, true);
    });
    await open(b);
    await start(b);
    await ask(b, "백성을 위해 어떤 일을 했나요?");
    await goHome(b);
    const observed = a.waitForResponse(reply => reply.url().endsWith("/api/sessions/browser") && reply.status() === 200);
    await open(a);
    await observed;
    await holdNextArchiveOpen(a);
    await button(a, "세종대왕 만나기").click();
    await a.waitForFunction(() => window.archiveDeleteIsHeld === true);
    try {
      await start(b);
      await ask(b);
      const before = await (await api(context, "/api/sessions/browser")).json();
      const preparation = a.waitForResponse(isPreparation);
      await a.evaluate(() => window.releaseArchiveDelete());
      assert.equal((await preparation).status(), 409);
      await a.getByRole("main").getByRole("alert").filter({ hasText: /다른 화면에서 대화가 변경/ }).waitFor();
      const after = await (await api(context, "/api/sessions/browser")).json();
      assert.equal(after.session.sessionId, before.session.sessionId);
      await ask(b, "백성을 위해 어떤 일을 했나요?");
      await b.getByText(/백성의 삶을 더 편안하게/).waitFor();
      await goHome(b);
      await start(b);
      const records = await list(b);
      await records.getByRole("button").filter({ hasText: "백성을 위해 어떤 일을 했나요?" }).waitFor();
      await records.getByRole("button").filter({ hasText: "훈민정음은 왜 만들었나요?" }).waitFor();
    } finally { await a.evaluate(() => window.releaseArchiveDelete()); }
  });
}

async function cleanupNoticeDoesNotRejectCurrentStart() {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    await open(a);
    await open(b);
    await start(b);
    await ask(b);
    const history = await list(b);
    await button(history, "모든 대화 기록 삭제").click();
    await b.route("**/api/sessions/current", route => route.abort(), { times: 1 });
    await button(history, "모두 삭제하기").click();
    await b.getByRole("main").getByRole("alert").filter({ hasText: "남은 정리" }).waitFor();
    await start(b);
    await ask(b, "백성을 위해 어떤 일을 했나요?");
    const active = await (await api(context, "/api/sessions/browser")).json();
    await holdNextArchiveOpen(a);
    await button(a, "세종대왕 만나기").click();
    await a.waitForFunction(() => window.archiveDeleteIsHeld === true);
    try {
      const deletion = b.waitForResponse(response => response.url().endsWith("/api/sessions/current") && response.request().method() === "DELETE");
      await button(b, "삭제 마무리").click();
      assert.equal((await deletion).status(), 409);
      await button(b, "삭제 마무리").waitFor({ state: "hidden" });
      assert.equal((await (await api(context, "/api/sessions/browser")).json()).generation, active.generation);
      const committed = a.waitForResponse(isStart);
      await a.evaluate(() => window.releaseArchiveDelete());
      assert.equal((await committed).status(), 201);
      await chat(a).waitFor();
      await ask(a, "백성을 위해 어떤 일을 했나요?");
      await goHome(a);
      await start(a);
      const records = await list(a);
      await records.getByRole("button").filter({ hasText: "백성을 위해 어떤 일을 했나요?" }).waitFor();
      assert.equal(await records.getByRole("button").filter({ hasText: "훈민정음은 왜 만들었나요?" }).count(), 0);
    } finally { await a.evaluate(() => window.releaseArchiveDelete()); }
  });
}

async function recoverLostCommitInPlace() {
  await withContext(async context => {
    const page = await context.newPage();
    await open(page);
    const committed = Promise.withResolvers();
    await page.route("**/api/sessions", async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      committed.resolve(await response.json());
      await route.abort();
    }, { times: 1 });
    await start(page);
    const first = await committed.promise;
    const current = await (await api(context, "/api/sessions/browser")).json();
    assert.equal(current.session.sessionId, first.sessionId);
    await ask(page);
    await goHome(page);
    await start(page);
    await (await list(page)).getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).waitFor();
  });
}

async function resumeStartWithOriginalArchiveOrder() {
  await withContext(async context => {
    const older = await context.newPage(), newer = await context.newPage();
    await older.addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", { value: undefined, configurable: true });
      window.addEventListener("storage", event => event.stopImmediatePropagation(), true);
      window.addEventListener("focus", event => event.stopImmediatePropagation(), true);
    });
    await open(older);
    await start(older);
    await ask(older);
    const drawer = await list(older);
    await button(drawer, "모든 대화 기록 삭제").click();
    await open(newer);
    await newer.route("**/api/sessions/prepare", async route => {
      const response = await route.fetch();
      await newer.evaluate(() => {
        const transaction = IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction = function (stores, ...options) {
          if (this.name.endsWith(":sejong-chat-archive-v2") && Array.isArray(stores) && stores.includes("chats")) {
            IDBDatabase.prototype.transaction = transaction;
            throw new DOMException("injected confirmation read failure", "UnknownError");
          }
          return transaction.call(this, stores, ...options);
        };
      });
      await route.fulfill({ response });
    }, { times: 1 });
    const response = newer.waitForResponse(isPreparation);
    await button(newer, "세종대왕 만나기").click();
    const prepared = await (await response).json();
    await newer.getByRole("alert").filter({ hasText: "대화 기록을 읽지 못했어요" }).waitFor();
    const pending = await newer.evaluate(() => window.history.state["sejong-preview:/sejong-review:sejong-pending-preview-start"]);
    assert.equal(typeof pending.id, "string");
    assert.equal(pending.archivePosition, undefined);

    const deletionHeld = Promise.withResolvers(), releaseDeletion = Promise.withResolvers();
    await older.route("**/api/sessions/current", async route => {
      deletionHeld.resolve();
      await releaseDeletion.promise;
      await route.continue();
    }, {times: 1});
    try {
      await button(drawer, "모두 삭제하기").click();
      await deletionHeld.promise;
      await newer.reload();
      await waitForHome(newer);
      const replay = newer.waitForResponse(isPreparation);
      await button(newer, "세종대왕 만나기").click();
      const repeated = await replay;
      assert.equal((await repeated.json()).sessionId, prepared.sessionId);
      assert.equal((await repeated.request().allHeaders())["x-sejong-start-id"], pending.id);
      await newer.getByRole("alert").filter({ hasText: "다른 탭에서 대화 기록을 삭제했어요" }).waitFor();
      await start(newer);
      const deletion = older.waitForResponse(response => response.url().endsWith("/api/sessions/current") && response.request().method() === "DELETE");
      releaseDeletion.resolve();
      assert.equal((await deletion).status(), 409);
      assert.equal(await (await list(newer)).getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).count(), 0);
    } finally { releaseDeletion.resolve(); }
  });
}

async function recoverCommitAcrossOlderClear(fault) {
  await withContext(async context => {
    const oldTab = await context.newPage(), newTab = await context.newPage();
    await open(oldTab);
    await start(oldTab);
    await ask(oldTab);
    const oldHistory = await list(oldTab);
    await button(oldHistory, "모든 대화 기록 삭제").click();
    if (fault === "archive") {
      await newTab.addInitScript(() => {
        const open = IDBFactory.prototype.open;
        window.reviewArchiveConnections = [];
        IDBFactory.prototype.open = function (name, ...args) {
          const request = open.call(this, name, ...args);
          if (name.endsWith(":sejong-chat-archive-v2")) {
            request.addEventListener("success", () => window.reviewArchiveConnections.push(request.result));
          }
          return request;
        };
      });
    }
    await open(newTab);

    const commitSent = Promise.withResolvers(), commitAllowed = Promise.withResolvers(), accepted = Promise.withResolvers();
    const deleteSent = Promise.withResolvers(), deleteAllowed = Promise.withResolvers();
    let loseRecovery = false;
    await newTab.route("**/api/sessions/prepare", route => {
      if (!loseRecovery) return route.continue();
      loseRecovery = false;
      return route.abort();
    });
    await newTab.route("**/api/sessions", async route => {
      commitSent.resolve();
      await commitAllowed.promise;
      const reply = await route.fetch();
      assert.equal(reply.status(), 201);
      accepted.resolve(await reply.json());
      if (fault === "response") {
        loseRecovery = true;
        await route.abort();
      } else {
        await newTab.evaluate(() => {
          for (const connection of window.reviewArchiveConnections) connection.close();
        });
        await route.fulfill({ response: reply });
      }
    }, { times: 1 });
    await oldTab.route("**/api/sessions/current", async route => {
      deleteSent.resolve();
      await deleteAllowed.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await button(newTab, "세종대왕 만나기").click();
      await commitSent.promise;
      await button(oldHistory, "모두 삭제하기").click();
      await deleteSent.promise;
      commitAllowed.resolve();
      const original = await accepted.promise;
      await newTab.getByRole("main").getByRole("alert").waitFor();
      assert.equal(await chat(newTab).count(), 0);
      await newTab.reload();
      await waitForHome(newTab);
      const recovered = newTab.waitForResponse(isPreparation);
      await start(newTab);
      assert.equal((await (await recovered).json()).sessionId, original.sessionId);
      const staleDelete = oldTab.waitForResponse(reply => reply.url().endsWith("/api/sessions/current"));
      deleteAllowed.resolve();
      assert.equal((await staleDelete).status(), 409);
      await ask(newTab, "백성을 위해 어떤 일을 했나요?");
      await newTab.getByText(/백성의 삶을 더 편안하게/).waitFor();
      await goHome(newTab);
      await start(newTab);
      const records = await list(newTab);
      await records.getByRole("button", { name: /백성을 위해 어떤 일을 했나요/ }).waitFor();
      assert.equal(await records.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).count(), 0);
    } finally {
      commitAllowed.resolve();
      deleteAllowed.resolve();
    }
  });
}

async function delayedCommitCannotPublishReplacedConversation() {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    await open(a);
    const accepted = Promise.withResolvers(), release = Promise.withResolvers();
    await a.route("**/api/sessions", async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      accepted.resolve(await response.json());
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await button(a, "세종대왕 만나기").click();
      const first = await accepted.promise;
      const observed = b.waitForResponse(reply => reply.url().endsWith("/api/sessions/browser") && reply.status() === 200);
      await open(b);
      assert.equal((await (await observed).json()).session.sessionId, first.sessionId);
      await start(b);
      await ask(b);
      const current = await (await api(context, "/api/sessions/browser")).json();
      assert.notEqual(current.session.sessionId, first.sessionId);
      release.resolve();
      await a.getByRole("main").getByRole("alert").filter({ hasText: /다른 화면에서 대화가 변경/ }).waitFor();
      assert.equal(await chat(a).count(), 0);
      await ask(b, "백성을 위해 어떤 일을 했나요?");
      await b.getByText(/백성의 삶을 더 편안하게/).waitFor();
      await goHome(b);
      await start(b);
      const history = await list(b);
      await history.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).click();
      await history.getByText("백성을 위해 어떤 일을 했나요?", { exact: true }).waitFor();
    } finally { release.resolve(); }
  });
}

async function delayedClickStatusCannotAuthorizeNewerSession() {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    await open(b);
    await start(b);
    await ask(b);
    await goHome(b);
    const observed = a.waitForResponse(reply => reply.url().endsWith("/api/sessions/browser") && reply.status() === 200);
    await open(a);
    await observed;
    const sent = Promise.withResolvers(), release = Promise.withResolvers();
    await a.route("**/api/sessions/browser", async route => {
      sent.resolve();
      await release.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await button(a, "세종대왕 만나기").click();
      await sent.promise;
      await start(b);
      await ask(b, "백성을 위해 어떤 일을 했나요?");
      const current = await (await api(context, "/api/sessions/browser")).json();
      const rejected = a.waitForResponse(isPreparation);
      release.resolve();
      assert.equal((await rejected).status(), 409);
      await a.getByRole("main").getByRole("alert").filter({ hasText: /다른 화면에서 대화가 변경/ }).waitFor();
      assert.equal((await (await api(context, "/api/sessions/browser")).json()).session.sessionId, current.session.sessionId);
      await ask(b);
      await goHome(b);
      await start(b);
      const history = await list(b);
      await history.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).waitFor();
      await history.getByRole("button", { name: /백성을 위해 어떤 일을 했나요/ }).click();
      await history.getByText("훈민정음은 왜 만들었나요?", { exact: true }).waitFor();
    } finally { release.resolve(); }
  });
}

async function preserveAnswerDuringReset(fail) {
  await withContext(async context => {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const fetchRequest = window.fetch;
      window.resetTurnAborted = false;
      window.fetch = (url, options) => {
        if (typeof url !== "string" || !url.endsWith("/api/turns")) return fetchRequest(url, options);
        const { requestId } = JSON.parse(options.body);
        return new Promise((resolve, reject) => {
          options.signal.addEventListener("abort", () => { window.resetTurnAborted = true; reject(options.signal.reason); });
          window.deliverResetAnswer = () => resolve(Response.json({
            status: "approved", requestId,
            answer: { answerId: "reset-held-answer", kind: "grounded", text: "준비 중이던 답변이 도착했어요.", sources: [] },
          }));
        });
      };
    });
    await open(page);
    await start(page);
    await ask(page);
    const original = await (await api(context, "/api/sessions/browser")).json();
    const prepared = Promise.withResolvers(), release = Promise.withResolvers();
    await page.route("**/api/sessions/prepare", async route => {
      prepared.resolve();
      await release.promise;
      if (fail) await route.abort();
      else await route.continue();
    }, { times: 1 });
    try {
      await page.getByRole("textbox", { name: "이어서 궁금한 점을 물어보세요" }).fill("태종은 어떤 임금이었나요?");
      await button(page, "질문 보내기").click();
      await page.waitForFunction(() => typeof window.deliverResetAnswer === "function");
      await button(page, "새 대화").click();
      await button(page, "새로 시작하기").click();
      await prepared.promise;
      assert.equal(await page.evaluate(() => window.resetTurnAborted), false);
      assert.equal((await (await api(context, "/api/sessions/browser")).json()).session.sessionId, original.session.sessionId);
      if (fail) {
        release.resolve();
        await page.locator(".service-notice").waitFor();
        await button(page, "답변 취소").waitFor();
      }
      await page.evaluate(() => window.deliverResetAnswer());
      await page.getByText("준비 중이던 답변이 도착했어요.", { exact: true }).waitFor();
      if (fail) {
        await ask(page, "백성을 위해 어떤 일을 했나요?");
        await goHome(page);
        await start(page);
      } else {
        release.resolve();
        await chat(page).getByText("태종은 어떤 임금이었나요?", { exact: true }).waitFor({ state: "hidden" });
      }
      const records = await list(page);
      await records.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).click();
      if (fail) await records.getByText("백성을 위해 어떤 일을 했나요?", { exact: true }).waitFor();
      await records.getByText("준비 중이던 답변이 도착했어요.", { exact: true }).waitFor();
    } finally { release.resolve(); }
  });
}

async function clearReservedDuringCommitCannotEraseNewChat() {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    await open(a);
    await start(a);
    await ask(a);
    const oldHistory = await list(a);
    await button(oldHistory, "모든 대화 기록 삭제").click();
    await open(b);
    const committing = Promise.withResolvers(), continueCommit = Promise.withResolvers();
    await b.route("**/api/sessions", async route => {
      committing.resolve();
      await continueCommit.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await button(b, "세종대왕 만나기").click();
      await committing.promise;
      await holdNextArchiveOpen(a);
      await button(oldHistory, "모두 삭제하기").click();
      await a.waitForFunction(() => window.archiveDeleteIsHeld === true);
      continueCommit.resolve();
      await chat(b).waitFor();
      await ask(b, "백성을 위해 어떤 일을 했나요?");
      const newer = (await (await api(context, "/api/sessions/browser")).json()).session.sessionId;
      const deleteResponse = a.waitForResponse(reply => reply.url().endsWith("/api/sessions/current"));
      await a.evaluate(() => window.releaseArchiveDelete());
      assert.equal((await deleteResponse).status(), 409);
      assert.equal((await (await api(context, "/api/sessions/browser")).json()).session.sessionId, newer);
      await ask(b);
      await goHome(b);
      await b.reload();
      await start(b);
      const records = await list(b);
      assert.equal(await records.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).count(), 0);
      await records.getByRole("button", { name: /백성을 위해 어떤 일을 했나요/ }).click();
      await records.getByText("훈민정음은 왜 만들었나요?", { exact: true }).waitFor();
    } finally {
      continueCommit.resolve();
      await a.evaluate(() => window.releaseArchiveDelete?.());
    }
  });
}

async function recoverWhilePreviousTabClears(duringFinalCheck) {
  await withContext(async context => {
    const older = await context.newPage(), newer = await context.newPage();
    await open(older);
    await start(older);
    await ask(older);
    await goHome(older);
    await start(older);
    const drawer = await list(older);
    await drawer.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).waitFor();
    await button(drawer, "모든 대화 기록 삭제").click();
    await open(newer);

    const reached = Promise.withResolvers(), release = Promise.withResolvers();
    let sessionId, attemptId;
    let loseLookup = false, holdStatus = false, commits = 0;
    newer.on("request", request => {
      if (request.method() === "POST" && request.url() === origin + prefix + "/api/sessions") commits++;
    });
    await newer.route("**/api/sessions", async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      sessionId = (await response.json()).sessionId;
      attemptId = route.request().headers()["x-sejong-start-id"];
      loseLookup = true;
      await route.abort();
    }, { times: 1 });
    await newer.route("**/api/sessions/prepare", async route => {
      if (loseLookup) {
        loseLookup = false;
        return route.abort();
      }
      const response = await route.fetch();
      if ((await response.json()).status === "created") {
        assert.equal(route.request().headers()["x-sejong-start-id"], attemptId);
        if (duringFinalCheck) holdStatus = true;
        else {
          reached.resolve();
          await release.promise;
        }
      }
      await route.fulfill({ response });
    });
    await newer.route("**/api/sessions/browser", async route => {
      if (!holdStatus) return route.continue();
      holdStatus = false;
      const response = await route.fetch();
      assert.equal((await response.json()).session.sessionId, sessionId);
      reached.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      await button(newer, "세종대왕 만나기").click();
      await newer.getByRole("main").getByRole("alert").waitFor();
      await newer.reload();
      await waitForHome(newer);
      await button(newer, "세종대왕 만나기").click();
      await reached.promise;
      const deleted = older.waitForResponse(reply => reply.url().endsWith("/api/sessions/current"));
      await button(drawer, "모두 삭제하기").click();
      assert.equal((await deleted).status(), 409);
      await older.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
      release.resolve();
      await chat(newer).waitFor();
      assert.equal(commits, 1);
      assert.equal((await (await api(context, "/api/sessions/browser")).json()).session.sessionId, sessionId);
      await ask(newer, "백성을 위해 어떤 일을 했나요?");
      await goHome(newer);
      await newer.reload();
      await waitForHome(newer);
      await start(newer);
      const history = await list(newer);
      await history.getByRole("button", { name: /백성을 위해 어떤 일을 했나요/ }).click();
      await history.getByText(/백성의 삶을 더 편안하게/).waitFor();
      await button(history, "목록으로").click();
      assert.equal(await history.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).count(), 0);
    } finally { release.resolve(); }
  });
}

async function refreshOutdatedConversation() {
  await withContext(async context => {
    const page = await context.newPage();
    await open(page);
    await start(page);
    await ask(page);
    const before = await (await api(context, "/api/sessions/browser")).json();

    await page.route("**/api/sessions", async route => {
      const headers = await route.request().allHeaders();
      headers["x-sejong-start-version"] = "2";
      await route.fulfill({ response: await route.fetch({ headers }) });
    }, { times: 1 });
    await button(page, "새 대화").click();
    await button(page, "새로 시작하기").click();
    const update = page.getByRole("dialog", { name: "테스트 버전이 바뀌었어요" });
    await update.getByText(/이 탭을 새로고침해 주세요/).waitFor();
    assert.equal(await page.getByRole("dialog", { name: "대화 시간이 만료되었어요" }).count(), 0);
    const after = await (await api(context, "/api/sessions/browser")).json();
    assert.equal(after.session.sessionId, before.session.sessionId);
    assert.equal(after.generation, before.generation);
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded" }),
      button(update, "새로고침").click(),
    ]);
    await waitForHome(page);
    await start(page);
    await (await list(page)).getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).waitFor();
  });
}

async function restoreIdentityForDeletion(keepIdentity) {
  await withContext(async context => {
    const page = await context.newPage();
    await open(page);
    await start(page);
    await ask(page);
    const target = await (await api(context, "/api/sessions/browser")).json();
    const drawer = await list(page);
    await button(drawer, "모든 대화 기록 삭제").click();
    const originalCookies = await context.cookies(address);
    await context.clearCookies({ name: "sejong_preview_session" });
    if (!keepIdentity) await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase("sejong-preview:/sejong-review:sejong-browser-identity");
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("test identity database is still in use"));
    }));
    const deletions = [];
    const bootstraps = [];
    page.on("response", response => {
      if (response.url().endsWith("/api/sessions/browser") && response.request().method() === "POST") {
        bootstraps.push(response.status());
      }
      if (!response.url().endsWith("/api/sessions/current") || response.request().method() !== "DELETE") return;
      deletions.push({
        status: response.status(),
        target: response.request().headers()["x-sejong-session-id"],
      });
    });
    await button(drawer, "모두 삭제하기").click();
    if (keepIdentity) {
      await page.getByRole("alert").filter({ hasText: "모든 대화 기록을 삭제했어요" }).waitFor();
      assert.deepEqual(bootstraps, [200]);
    } else {
      await page.getByRole("alert").filter({ hasText: "남은 정리" }).waitFor();
      assert.deepEqual(bootstraps, []);
      assert.deepEqual(deletions.map(({ status }) => status), [401]);
      await context.addCookies(originalCookies);
      await button(page, "삭제 마무리").click();
      await page.getByRole("alert").filter({ hasText: "대화 기록 삭제를 마쳤어요" }).waitFor();
      assert.deepEqual(bootstraps, []);
    }
    assert.deepEqual(deletions, [401, 200].map(status => ({ status, target: target.session.sessionId })));
    const current = await (await api(context, "/api/sessions/browser")).json();
    assert.equal(current.session, null);
  });
}

test("confirming deletion stops voice before a stalled archive transaction fails", { timeout: 45_000 }, async () => {
  await withContext(async context => {
    const page = await context.newPage();
    await page.goto(address + "&sample=1");
    await waitForHome(page);
    await start(page);
    await ask(page);
    await button(page, "말로 질문").click();
    await button(page, "대화 시작").click();
    const voice = page.locator(".voice-mode-panel [role=status]");
    await voice.getByText("듣는 중", { exact: true }).waitFor();
    const records = await list(page);
    await button(records, "모든 대화 기록 삭제").click();
    await holdNextArchiveOpen(page);
    await page.evaluate(() => {
      const clear = IDBObjectStore.prototype.clear;
      IDBObjectStore.prototype.clear = function () {
        IDBObjectStore.prototype.clear = clear;
        throw new DOMException("forced archive delete failure", "QuotaExceededError");
      };
    });
    try {
      await button(records, "모두 삭제하기").click();
      await page.waitForFunction(() => window.archiveDeleteIsHeld);
      await voice.getByText("대화 종료", { exact: true }).waitFor();
      assert.equal(await button(page, "대화 시작").isDisabled(), true);
    } finally {
      await page.evaluate(() => window.releaseArchiveDelete());
    }
    await records.getByRole("alert").filter({ hasText: "삭제를 완료하지 못했어요" }).waitFor();
    await button(records, "닫기").click();
    assert.equal(await button(page, "대화 시작").isEnabled(), true);
    await chat(page).getByText("훈민정음은 왜 만들었나요?", { exact: true }).waitFor();
  });
});

test("a pending browser clear preserves newer live and already archived transcripts from another tab", { timeout: 45_000 }, async () => {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const oldQuestion = "훈민정음은 왜 만들었나요?";
    const newQuestion = "백성을 위해 어떤 일을 했나요?";
    await Promise.all([open(a), open(b)]);
    await start(a);
    await ask(a, oldQuestion);
    await goHome(a);
    await start(a);
    const records = await list(a);
    await records.getByRole("button").filter({ hasText: oldQuestion }).waitFor();
    await button(records, "모든 대화 기록 삭제").click();
    await holdNextArchiveOpen(a);
    await button(records, "모두 삭제하기").click();
    try {
      await a.waitForFunction(() => window.archiveDeleteIsHeld);
      await start(b);
      await ask(b, newQuestion);
      await goHome(b);
      await start(b);
      await ask(b, newQuestion);
      const newer = await (await api(context, "/api/sessions/browser")).json();
      await a.evaluate(() => window.releaseArchiveDelete?.());
      await a.getByRole("alert").filter({ hasText: "모든 대화 기록을 삭제했어요" }).waitFor();
      await chat(b).getByText(newQuestion, { exact: true }).waitFor();
      assert.equal((await (await api(context, "/api/sessions/browser")).json()).session.sessionId, newer.session.sessionId);
      await goHome(b);
      await b.reload();
      await waitForHome(b);
      await start(b);
      const history = await list(b);
      const newerRecords = history.getByRole("button").filter({ hasText: newQuestion });
      await newerRecords.nth(1).waitFor();
      assert.equal(await newerRecords.count(), 2);
      assert.equal(await history.getByRole("button").filter({ hasText: oldQuestion }).count(), 0);
    } finally {
      await a.evaluate(() => window.releaseArchiveDelete?.());
    }
  });
});

for (const saveFirst of [false, true]) test(
  `a predecessor clear trims only pre-click turns from a ${saveFirst ? "saved" : "live"} replacement conversation`,
  { timeout: 45_000 }, async () => withContext(async context => {
    const older = await context.newPage(), newer = await context.newPage();
    const seed = "훈민정음은 왜 만들었나요?";
    const beforeClick = "한글은 왜 만들었나요?";
    const pendingQuestion = "측우기는 어떻게 사용했나요?";
    const answer = "측우기로 내린 비의 양을 측정했단다.";
    await open(older);
    await start(older);
    await ask(older, seed);
    await goHome(older);
    await start(older);
    const records = await list(older);
    await records.getByRole("button").filter({ hasText: seed }).waitFor();
    await button(records, "모든 대화 기록 삭제").click();
    await button(records, "모두 삭제하기").waitFor();
    await older.waitForLoadState("networkidle");

    // An inactive tab has not yet observed the server-side replacement.
    const allowObservation = Promise.withResolvers();
    await older.route("**/api/sessions/browser", async route => {
      await allowObservation.promise;
      await route.continue().catch(() => {});
    });
    await open(newer);
    await start(newer);
    if (saveFirst) {
      await goHome(newer);
      await start(newer);
    }
    await ask(newer, beforeClick);
    const original = await (await api(context, "/api/sessions/browser")).json();
    const pending = Promise.withResolvers(), deliver = Promise.withResolvers();
    await newer.route("**/api/turns", async route => {
      const { requestId } = route.request().postDataJSON();
      pending.resolve();
      await deliver.promise;
      await route.fulfill({ json: { requestId, status: "approved", answer: {
        answerId: "held-after-clear", kind: "grounded", text: answer, sources: [],
      } } });
    }, { times: 1 });
    await newer.getByRole("textbox").fill(pendingQuestion);
    await button(newer, "질문 보내기").click();
    await pending.promise;
    await holdNextArchiveOpen(older);
    try {
      await button(records, "모두 삭제하기").click();
      await older.waitForFunction(() => window.archiveDeleteIsHeld);
      allowObservation.resolve();
      deliver.resolve();
      await chat(newer).getByText(answer, { exact: true }).waitFor();
      if (saveFirst) await goHome(newer);
      await older.evaluate(() => window.releaseArchiveDelete());
      await older.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
      const current = await (await api(context, "/api/sessions/browser")).json();
      assert.equal(current.session.sessionId, original.session.sessionId);
      if (!saveFirst) {
        await chat(newer).getByText(beforeClick, { exact: true }).waitFor({ state: "detached" });
        await chat(newer).getByText(pendingQuestion, { exact: true }).waitFor();
        assert.equal(await newer.getByRole("textbox").isEnabled(), true);
        // The question's receipt remains valid if IndexedDB fails only at answer delivery.
        const followup = "측우기로 무엇을 알 수 있나요?";
        const followupAnswer = "내린 비의 양을 알 수 있단다.";
        const reply = Promise.withResolvers();
        await newer.route("**/api/turns", async route => {
          assert.equal(route.request().headers()["x-sejong-session-id"], original.session.sessionId);
          await reply.promise;
          await route.fulfill({ json: { requestId: route.request().postDataJSON().requestId, status: "approved",
            answer: { answerId: "followup-after-clear", kind: "grounded", text: followupAnswer, sources: [] } } });
        }, { times: 1 });
        await newer.getByRole("textbox").fill(followup);
        await button(newer, "질문 보내기").click();
        await chat(newer).getByText(followup, { exact: true }).waitFor();
        await newer.evaluate(() => {
          const get = IDBObjectStore.prototype.get;
          IDBObjectStore.prototype.get = function(key) {
            if (key === "operation-order" && this.transaction.mode === "readonly") {
              IDBObjectStore.prototype.get = get;
              window.answerReceiptReadFailed = true;
              throw new DOMException("Injected receipt read failure", "UnknownError");
            }
            return get.call(this, key);
          };
        });
        reply.resolve();
        await chat(newer).getByText(followupAnswer, { exact: true }).waitFor();
        assert.equal(await newer.evaluate(() => window.answerReceiptReadFailed), true);
      }
      // Reload directly from the live chat or from home after an explicit archive.
      await newer.reload();
      await waitForHome(newer);
      await start(newer);
      const archive = await list(newer);
      await archive.getByRole("button").filter({ hasText: pendingQuestion }).click();
      await archive.getByText(answer, { exact: true }).waitFor();
      if (!saveFirst) await archive.getByText("내린 비의 양을 알 수 있단다.", { exact: true }).waitFor();
      assert.equal(await archive.getByText(beforeClick, { exact: true }).count(), 0);
      await button(archive, "목록으로").click();
      assert.equal(await archive.getByRole("button").filter({ hasText: seed }).count(), 0);
      assert.equal(await archive.getByRole("button").filter({ hasText: beforeClick }).count(), 0);
    } finally {
      deliver.resolve();
      allowObservation.resolve();
      await older.evaluate(() => window.releaseArchiveDelete?.());
    }
  })
);

async function lateCancelDuringDeletion(cancelFirst) {
  await withContext(async context => {
    const page = await context.newPage();
    await open(page);
    await start(page);
    const turnStarted = Promise.withResolvers(), stopTurn = Promise.withResolvers();
    const cancelStarted = Promise.withResolvers(), failCancel = Promise.withResolvers();
    await page.route("**/api/turns", async route => {
      turnStarted.resolve();
      await stopTurn.promise;
      await route.abort().catch(() => {});
    }, { times: 1 });
    await page.route("**/api/requests/*", async route => {
      if (route.request().method() !== "DELETE") { await route.continue(); return; }
      cancelStarted.resolve();
      await failCancel.promise;
      await route.abort();
    }, { times: 1 });
    try {
      await page.getByRole("textbox", { name: "이어서 궁금한 점을 물어보세요" }).fill("태종은 어떤 임금이었나요?");
      await button(page, "질문 보내기").click();
      await turnStarted.promise;
      if (cancelFirst) {
        await button(page, "답변 취소").click();
        await cancelStarted.promise;
      }
      const records = await list(page);
      await button(records, "모든 대화 기록 삭제").click();
      await button(records, "모두 삭제하기").click();
      await cancelStarted.promise;
      const deleted = page.getByRole("alert").filter({ hasText: "모든 대화 기록을 삭제했어요." });
      await deleted.waitFor();
      const failed = page.waitForEvent("requestfailed", request => request.method() === "DELETE" && request.url().includes("/api/requests/"));
      failCancel.resolve();
      await failed;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await deleted.isVisible(), true);
      assert.equal((await (await api(context, "/api/sessions/browser")).json()).session, null);
    } finally {
      stopTurn.resolve();
      failCancel.resolve();
    }
  });
}

test("an automatic cancellation failure cannot replace the completed delete notice", { timeout: 45_000 }, () => lateCancelDuringDeletion(false));
test("a manual cancellation failure that arrives after deletion cannot replace its notice", { timeout: 45_000 }, () => lateCancelDuringDeletion(true));
test("a stale archive notification preserves the replacement transcript", { timeout: 45_000 }, delayedArchiveNotice);
test("retry after a lost server delete response preserves new history across reload", { timeout: 45_000 }, retryArchiveDelete);
test("retrying a stale reset cannot rearchive deleted content", { timeout: 45_000 }, obsoleteArchiveDoesNotReturn);
test("a stale start after a clear can be retried without reviving old history", { timeout: 45_000 }, () => overlapStartDelete(true));
test("a scoped delete arriving after a replacement start leaves its session and history intact", { timeout: 45_000 }, () => overlapStartDelete(false));
test("a reload after a lost response adopts the accepted start only once", { timeout: 45_000 }, resumeAcceptedStart);
test("a failed archive open does not start a server session or expire another tab", { timeout: 45_000 }, keepOtherSessionWhenArchiveFails);
test("a connection lost after prepare keeps the other tab and its records", { timeout: 45_000 }, () => keepCurrentDuringUnfinishedPreparation("connection"));
test("a lost prepare response keeps the other tab and its records", { timeout: 45_000 }, () => keepCurrentDuringUnfinishedPreparation("response"));
test("a delayed first click cannot replace a newer session even with missing tab notices", { timeout: 45_000 }, delayedStartCannotReplaceNewerConversation);
test("a rejected old deletion retry does not prevent a valid start", { timeout: 45_000 }, cleanupNoticeDoesNotRejectCurrentStart);
test("a lost commit response recovers the same session in place", { timeout: 45_000 }, recoverLostCommitInPlace);
test("retrying a prepared start cannot move its archive position past a later clear", { timeout: 45_000 }, resumeStartWithOriginalArchiveOrder);
test("a committed retry recovers its new archive position after an older scoped clear", { timeout: 45_000 }, () => recoverCommitAcrossOlderClear("response"));
test("a failed archive check after commit retains the same retry without opening an unsavable chat", { timeout: 45_000 }, () => recoverCommitAcrossOlderClear("archive"));
test("a delayed commit response cannot publish a session another tab replaced", { timeout: 45_000 }, delayedCommitCannotPublishReplacedConversation);
test("a delayed status response cannot change the session observed at the click", { timeout: 45_000 }, delayedClickStatusCannotAuthorizeNewerSession);
test("a failed reset preparation leaves the current answer and archived turns alone", { timeout: 45_000 }, () => preserveAnswerDuringReset(true));
test("an answer completed during reset preparation is included in the archived transcript", { timeout: 45_000 }, () => preserveAnswerDuringReset(false));
test("a delayed clear reserved before finalizing the replacement cannot erase its active or archived turns", { timeout: 45_000 }, clearReservedDuringCommitCannotEraseNewChat);
test("a previous-tab clear before returning the committed receipt preserves the recovered chat", { timeout: 45_000 }, () => recoverWhilePreviousTabClears(false));
test("a previous-tab clear during the final status check preserves the recovered chat", { timeout: 45_000 }, () => recoverWhilePreviousTabClears(true));
test("an outdated reset shows a reload action and retains the saved conversation", { timeout: 45_000 }, refreshOutdatedConversation);
test("a missing cookie restores browser identity before retrying the same deletion target", { timeout: 45_000 }, () => restoreIdentityForDeletion(true));
test("missing credentials keep the deletion pending instead of creating a replacement identity", { timeout: 45_000 }, () => restoreIdentityForDeletion(false));
