import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromiumRuntime } from "../helpers/browser-audio.mjs";

const prefix = "/sejong-review";
const fixtures = [];
let sampleFixture;
let browser;
let origin;
let address;

// Deliberately distinct Q/A pairs so a stale snapshot or mispaired answer cannot pass.
const modelTurns = [
  { question: "첫 질문을 읽어 줄래요?", answer: "첫 질문을 읽었단다." },
  { question: "다음 질문도 읽어 줄래요?", answer: "다음 질문도 읽었단다." },
  { question: "방금 질문에 이어 대답해 줄래요?", answer: "방금 질문에 이어 대답하마." },
];
const modelPrompts = [];
const model = createHttpServer(async (req, res) => {
  try {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/generate");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { prompt } = JSON.parse(Buffer.concat(chunks).toString());
    const turn = modelTurns.find(({ question }) => prompt.includes("[사용자 질문]\n" + question + "\n"));
    assert.ok(turn);
    modelPrompts.push(prompt);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ response: JSON.stringify({ kind: "conversation", text: turn.answer, factIds: [] }),
      prompt_eval_count: 20, eval_count: 5 }));
  } catch { res.writeHead(400); res.end(); }
});

async function launchFixture(development = false, mount = prefix) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), "sejong-archive-ordering-"));
  const fixture = { directory };
  fixtures.push(fixture);
  for (const name of ["src", "data", "public", "tests/fixtures", "package.json", "tsconfig.json", "next.config.ts", "postcss.config.mjs"]) {
    await cp(join(root, name), join(directory, name), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(directory, "node_modules"), "dir");
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const address = origin + mount + "/realtime-poc?bargein=off";
  // Keep the two open documents on a single build while API routes are exercised.
  const next = "node_modules/next/dist/bin/next";
  const env = { PATH: process.env.PATH, APP_ORIGIN: origin, NEXT_PUBLIC_SEJONG_BASE_PATH: mount,
    NEXT_TELEMETRY_DISABLED: "1", REALTIME_POC_ENABLED: "1" };
  if (!development) await promisify(execFile)(process.execPath, [next, "build", "--webpack"], { cwd: directory, env, timeout: 120000 });
  const mode = development ? ["dev", "--webpack"] : ["start"];
  const app = spawn(process.execPath, [next, ...mode, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: directory,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...env,
      OLLAMA_BASE_URL: "http://127.0.0.1:" + model.address().port, OLLAMA_MODEL: "qwen3.5:4b-q4_K_M",
      OLLAMA_MAX_ATTEMPTS: "1", USAGE_DB_PATH: join(directory, "usage.sqlite"),
      // All browser cases share this local model and can exceed the default service-wide rate in one minute.
      USAGE_CALLS_PER_MINUTE: "400",
      USAGE_PROVIDER_PLANS: JSON.stringify({ "ollama:llm_generation": { mode: "free", maxCostMicros: 0 } }) },
  });
  fixture.app = app;
  let log = "";
  for (const stream of [app.stdout, app.stderr]) stream.on("data", data => { log = (log + data).slice(-5000); });
  let ready = false;
  for (let attempt = 0; !ready && attempt < 85 && app.exitCode === null; attempt++) {
    try { ready = (await fetch(address, { signal: AbortSignal.timeout(950) })).ok; } catch { /* Still starting. */ }
    if (!ready) await delay(250);
  }
  assert.ok(ready, log);
  return { origin, address };
}

before(async () => {
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  ({ origin, address } = await launchFixture());
  const chromium = await chromiumRuntime();
  const executablePath = process.env.SEJONG_BROWSER_EXECUTABLE_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
});

after(async () => {
  try { await browser?.close(); }
  finally {
    for (const { app, directory } of fixtures) {
      try {
        if (app?.pid && app.exitCode === null && app.signalCode === null) {
          const stopped = once(app, "exit");
          process.kill(-app.pid, "SIGTERM");
          await stopped;
        }
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
    if (model.listening) await new Promise(resolve => model.close(resolve));
  }
});

const button = (root, name) => root.getByRole("button", {name, exact:true});
const chat = page => page.getByRole("region", {name:"세종대왕과 이야기하기"});
const visibleArchive = page => page.getByRole("dialog", {name:"이전 대화", exact:true});
const isStart = reply => reply.url().endsWith(prefix + "/api/sessions") && reply.request().method() === "POST";
const isPreparation = reply => reply.url().endsWith(prefix + "/api/sessions/prepare") && reply.request().method() === "POST";
const api = (context, path, method="GET", {data, generation, sessionId, targetOrigin = origin}={}) => context.request.fetch(targetOrigin + prefix + path, {
  method, data,
  headers: { "Origin": targetOrigin, ...(generation ? {"X-Sejong-Generation":generation} : {}), ...(sessionId ? {"X-Sejong-Session-Id":sessionId} : {}) }
});

async function open(page, url = address) {
  await page.goto(url);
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
async function withContext(fn, fixture = { origin, address }) {
  const context = await browser.newContext();
  context.setDefaultTimeout(9_000);
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype,"locks",{configurable:true,get:()=>undefined});
  });
  try { await fn(context, fixture.address); }
  finally {
    try {
      const targetOrigin = fixture.origin;
      const state = await (await api(context,"/api/sessions/browser","GET",{targetOrigin})).json();
      if (state.session) await api(context,"/api/sessions/current","DELETE",{targetOrigin,generation:state.generation,sessionId:state.session.sessionId});
    } catch { /* Preserve the original test failure if a browser process stopped. */ }
    finally { await context.close().catch(() => {}); }
  }
}

// The application intentionally exposes sample=1 only in development.
async function withSampleContext(fn) {
  sampleFixture ??= launchFixture(true);
  return withContext(fn, await sampleFixture);
}

async function readArchiveRows() {
  const read = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const db = await read(indexedDB.open("sejong-preview:/sejong-review:sejong-chat-archive-v2"));
  try { return await read(db.transaction("chats").objectStore("chats").getAll()); }
  finally { db.close(); }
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
    const questions = ["백성을 위해 어떤 일을 했나요?", "훈민정음은 왜 만들었나요?"];
    const original = await newer.evaluate(readArchiveRows);
    assert.deepEqual(original.map(row => row.turns.map(turn => turn.question)).sort(), questions.map(q => [q]).sort());
    for (const row of original) {
      const turn = row.turns[0];
      assert.equal(turn.status, "answered");
      assert.match(turn.answer.text, turn.question === questions[0] ? /^백성의 삶을 더 편안하게/ : /^우리말이 중국말과 달라/);
    }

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
    assert.deepEqual(await newer.evaluate(readArchiveRows), original);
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

async function retryAgainstSuccessor(page, binding) {
  const retry = button(page, "삭제 마무리");
  const [response] = await Promise.all([
    page.waitForResponse(reply => reply.url() === origin + prefix + "/api/sessions/browser" && reply.request().method() === "GET"),
    retry.click(),
  ]);
  assert.equal(response.status(), 200);
  const current = await response.json();
  assert.equal(current.session?.sessionId, binding.sessionId);
  assert.equal(current.generation, binding.generation);
  await page.getByText("대화 기록 삭제를 마쳤어요.", { exact: true }).waitFor();
  await retry.waitFor({ state: "hidden" });
}

async function readPendingServerTargets(page) {
  return page.evaluate(async () => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("sejong-preview:/sejong-review:sejong-chat-archive-v2"));
    try {
      const archive = await read(db.transaction("meta").objectStore("meta").get("archive"));
      return archive.pendingDeletions.filter(receipt => receipt.serverPending).map(receipt => receipt.target);
    } finally { db.close(); }
  });
}

async function retryArchiveDelete() {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const deletes = trackSessionDeletes(context);
    await Promise.all([open(a), open(b)]);
    const original = await startWithBinding(a);
    await askModel(a, original, modelTurns[0]);
    const drawer = await list(a);
    await button(drawer, "모든 대화 기록 삭제").click();
    let statusUnavailable = false;
    let failedReads = 0;
    await a.route("**/api/sessions/browser", route => {
      if (!statusUnavailable || route.request().method() !== "GET") return route.continue();
      failedReads++;
      return route.abort("connectionreset");
    });
    await a.route("**/api/sessions/current", async route => {
      assert.equal((await route.fetch()).status(), 200);
      statusUnavailable = true;
      await route.abort("connectionreset");
    }, { times: 1 });
    await button(drawer, "모두 삭제하기").click();
    await a.getByRole("alert").filter({ hasText: "남은 정리" }).waitFor();
    assert.ok(failedReads > 0, "the deleting tab could not verify the lost reply");
    assert.equal((await (await api(context, "/api/sessions/browser")).json()).session, null);
    assert.deepEqual(await a.evaluate(readArchiveRows), []);
    statusUnavailable = false;
    await reloadHome(a);
    await button(a, "삭제 마무리").waitFor();
    assert.deepEqual(await readPendingServerTargets(a), [original]);
    const live = await startWithBinding(b);
    assert.notEqual(live.sessionId, original.sessionId);
    await askModel(b, live, modelTurns[1]);
    await retryAgainstSuccessor(a, live);
    await askModel(b, live, modelTurns[2]);
    await reloadHome(a);
    assert.deepEqual(await readPendingServerTargets(a), []);
    assert.equal(await button(a, "삭제 마무리").count(), 0);
    await reloadHome(b);
    await assertCurrent(context, live);
    await assertArchivedTurns(b, modelTurns.slice(1));
    assert.deepEqual(deletes, [original], "a completed deletion must not be sent twice");
  });
}

for (const committed of [true, false]) test(
  committed ? "a lost delete reply with an empty server session finishes without a retry"
    : "a delete that never reached the server can be retried once for its still-current target",
  { timeout: 45000 }, () => withContext(async context => {
    const page = await context.newPage();
    const deletes = trackSessionDeletes(context);
    await open(page);
    const original = await startWithBinding(page);
    await askModel(page, original, modelTurns[0]);
    const drawer = await list(page);
    await button(drawer, "모든 대화 기록 삭제").click();
    await page.route("**/api/sessions/current", async route => {
      if (committed) assert.equal((await route.fetch()).status(), 200);
      await route.abort("connectionreset");
    }, { times: 1 });
    await button(drawer, "모두 삭제하기").click();
    if (committed) {
      await page.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
    } else {
      await page.getByRole("alert").filter({ hasText: "남은 정리" }).waitFor();
      await assertCurrent(context, original);
      assert.deepEqual(await readPendingServerTargets(page), [original]);
      const [reply] = await Promise.all([
        page.waitForResponse(response => isSessionDelete(response.request())),
        button(page, "삭제 마무리").click(),
      ]);
      assert.equal(reply.status(), 200);
      await page.getByText("대화 기록 삭제를 마쳤어요.", { exact: true }).waitFor();
    }
    assert.deepEqual(deletes, committed ? [original] : [original, original]);
    assert.equal((await (await api(context, "/api/sessions/browser")).json()).session, null);
    await reloadHome(page);
    await (await list(page)).getByText("보관된 대화가 없어요", { exact: true }).waitFor();
    assert.deepEqual(await readPendingServerTargets(page), []);
    assert.equal(await button(page, "삭제 마무리").count(), 0);
  })
);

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
    const original = await startWithBinding(b);
    const deletes = trackSessionDeletes(context);
    await ask(b);
    const history = await list(b);
    await button(history, "모든 대화 기록 삭제").click();
    await b.route("**/api/sessions/current", route => route.abort(), { times: 1 });
    await button(history, "모두 삭제하기").click();
    await b.getByRole("main").getByRole("alert").filter({ hasText: "남은 정리" }).waitFor();
    await assertCurrent(context, original);
    await start(b);
    await ask(b, "백성을 위해 어떤 일을 했나요?");
    const active = await (await api(context, "/api/sessions/browser")).json();
    await holdNextArchiveOpen(a);
    await button(a, "세종대왕 만나기").click();
    await a.waitForFunction(() => window.archiveDeleteIsHeld === true);
    try {
      await retryAgainstSuccessor(b, { sessionId: active.session.sessionId, generation: active.generation });
      assert.deepEqual(deletes, [original]);
      assert.equal((await (await api(context, "/api/sessions/browser")).json()).generation, active.generation);
      const committed = a.waitForResponse(isStart);
      await a.evaluate(() => window.releaseArchiveDelete());
      const response = await committed;
      assert.equal(response.status(), 201);
      const replacement = (await response.json()).sessionId;
      assert.notEqual(replacement, active.session.sessionId);
      await chat(a).waitFor();
      const question = "백성을 위해 어떤 일을 했나요?";
      await ask(a, question);
      await goHome(a);
      await start(a);
      const records = await list(a);
      const matches = records.getByRole("button").filter({ hasText: question });
      await matches.nth(1).waitFor();
      assert.equal(await matches.count(), 2);
      assert.equal(await records.getByRole("button").filter({ hasText: "훈민정음은 왜 만들었나요?" }).count(), 0);
      const rows = await a.evaluate(readArchiveRows);
      assert.deepEqual(rows.map(row => row.id).sort(), [active.session.sessionId, replacement].sort());
      for (const row of rows) assert.deepEqual(row.turns.map(t => [t.question, t.status]), [[question, "answered"]]);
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
    const predecessor = (await (await api(context, "/api/sessions/browser")).json()).session.sessionId;
    const oldHistory = await list(a);
    await button(oldHistory, "모든 대화 기록 삭제").click();
    await open(b);
    const committing = Promise.withResolvers(), continueCommit = Promise.withResolvers();
    await b.route("**/api/sessions", async route => {
      committing.resolve();
      await withinPhase(continueCommit.promise, "release of B commit", 45000);
      await route.continue();
    }, { times: 1 });
    try {
      await button(b, "세종대왕 만나기").click();
      await withinPhase(committing.promise, "B reaching commit before A reserves deletion");
      await stallConfirmedDeletion(a, b, predecessor);
      continueCommit.resolve();
      await chat(b).waitFor();
      const current = await (await api(context, "/api/sessions/browser")).json();
      const binding = { sessionId: current.session.sessionId, generation: current.generation };
      const [, first, followup] = modelTurns;
      await askModel(b, binding, first);
      const deleteResponse = a.waitForResponse(reply => reply.url().endsWith("/api/sessions/current") && reply.request().method() === "DELETE");
      await a.evaluate(() => window.releaseArchiveDelete());
      assert.equal((await deleteResponse).status(), 409);
      await a.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
      await assertCurrent(context, binding);
      const prompt = await askModel(b, binding, followup);
      assert.ok(prompt.includes(first.answer), "the model received the first approved answer on the same session");
      await b.reload();
      await waitForHome(b);
      await assertCurrent(context, binding);
      await assertArchivedTurns(b, [first, followup]);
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
  await withSampleContext(async (context, sampleAddress) => {
    const page = await context.newPage();
    await page.goto(sampleAddress + "&sample=1");
    await waitForHome(page);
    await start(page);
    await ask(page);
    await button(page, "음성 대화 시작").click();
    const voice = page.locator(".conversation-heading [role=status]");
    await voice.getByText("말씀해 주세요", { exact: true }).waitFor();
    await button(page, "대화 종료").waitFor();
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
      await button(page, "음성 대화 시작").waitFor();
      assert.equal(await voice.textContent(), "", "turn status must hide once voice stops");
      assert.equal(await button(page, "음성 대화 시작").isDisabled(), true);
    } finally {
      await page.evaluate(() => window.releaseArchiveDelete());
    }
    await records.getByRole("alert").filter({ hasText: "삭제를 완료하지 못했어요" }).waitFor();
    await button(records, "닫기").click();
    assert.equal(await button(page, "음성 대화 시작").isEnabled(), true);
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
test("reconciling an old deletion without resending it does not prevent a valid start", { timeout: 45_000 }, cleanupNoticeDoesNotRejectCurrentStart);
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

function withinPhase(promise, phase, ms = 12000) {
  return Promise.race([promise, delay(ms, undefined, { ref: false }).then(() => {
    throw new Error("Timed out during " + phase);
  })]);
}

// Pause the application's completion callback of the *specific* committed click.
// No IDB transaction or unrelated archive read is blocked while B proceeds.
async function stallConfirmedDeletion(a, b, target) {
  await a.evaluate(target => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, key, ...args) {
      const request = put.call(this, value, key, ...args);
      const tx = this.transaction;
      if (this.name !== "meta" || !tx.db.name.endsWith(":sejong-chat-archive-v2")) return request;
      // v4 reserved only an order in a meta-only transaction. New clients
      // write the target and unique deletion ID in the same durable reservation.
      const legacy = tx.db.version === 4 && key === "operation-order" && tx.objectStoreNames.length === 1;
      const entry = key === "delete-reservations" && value.findLast(e => e.target?.sessionId === target);
      if (!legacy && !entry) return request;
      IDBObjectStore.prototype.put = put;
      const complete = tx.oncomplete;
      tx.oncomplete = event => {
        window.heldDelete = { position: legacy ? value : entry.position, id: entry?.id, version: tx.db.version };
        window.releaseArchiveDelete = () => { window.releaseArchiveDelete = undefined; complete.call(tx, event); };
      };
      return request;
    };
  }, target);
  const confirm = button(visibleArchive(a), "모두 삭제하기");
  assert.ok(await confirm.isVisible(), "Predecessor lost its confirmation before the click: " + await a.locator("main").innerText());
  await confirm.click();
  await withinPhase(a.waitForFunction(() => !!window.heldDelete), "committing predecessor deletion reservation");
  const { position, id, version } = await a.evaluate(() => window.heldDelete);
  const durable = await b.evaluate(async ({ position, id }) => {
    const read = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const db = await read(indexedDB.open("sejong-preview:/sejong-review:sejong-chat-archive-v2"));
    try {
      const meta = db.transaction("meta").objectStore("meta");
      const [counter, reservations, cutoff] = await Promise.all([
        read(meta.get("operation-order")), read(meta.get("delete-reservations")), read(meta.get("clear-cutoff")),
      ]);
      return { order: counter.order, instance: counter.instanceId,
        reservation: reservations?.find(r => r.id === id), alreadyCleared: cutoff?.position.order >= position.order };
    } finally { db.close(); }
  }, { position, id });
  assert.equal(durable.order, position.order);
  assert.equal(durable.instance, position.instanceId);
  assert.equal(durable.alreadyCleared, false);
  if (version !== 4) {
    assert.ok(id);
    assert.equal(durable.reservation?.target?.sessionId, target);
    assert.deepEqual(durable.reservation?.position, position);
  }
}

// Lose the reply only after the real session POST has committed. Also lose the
// automatic lookup so the next user action has to replay the original attempt.
async function loseCommittedStart(page, beforeCommit = async () => {}) {
  let lost = false;
  const commits = [];
  await page.route("**/api/sessions", async route => {
    await beforeCommit();
    const response = await route.fetch();
    commits.push({ status: response.status(), body: await response.json(), headers: route.request().headers() });
    lost = true;
    await route.abort();
  });
  await page.route("**/api/sessions/prepare", async route => {
    if (!lost) return route.continue();
    lost = false;
    await route.abort();
  });
  return commits;
}

async function recoverCommittedStart(page, commits) {
  assert.equal(commits.length, 1);
  const [commit] = commits;
  assert.equal(commit.status, 201);
  const receipt = page.waitForResponse(isPreparation);
  await button(page, "세종대왕 만나기").click();
  const response = await receipt;
  assert.equal(response.status(), 200);
  const body = await response.json();
  assert.equal(body.status, "created");
  assert.equal(body.sessionId, commit.body.sessionId);
  assert.equal(body.generation, commit.body.generation);
  const attemptId = commit.headers["x-sejong-start-id"];
  assert.ok(attemptId);
  assert.equal(response.request().headers()["x-sejong-start-id"], attemptId);
  const rejected = page.getByRole("main").getByRole("alert").filter({ hasText: "다른 탭에서 대화 기록을 삭제했어요" });
  await chat(page).or(rejected).waitFor();
  assert.equal(await rejected.count(), 0, "UI rejected the same committed attempt after predecessor clear");
  assert.equal(commits.length, 1);
  return { sessionId: body.sessionId, generation: body.generation };
}

async function submitQuestion(page, question) {
  await page.getByRole("textbox", { name: "이어서 궁금한 점을 물어보세요" }).fill(question);
  await button(page, "질문 보내기").click();
}

const turnResponse = reply => reply.url() === origin + prefix + "/api/turns" && reply.request().method() === "POST";

async function verifyModelReply(page, response, binding, turn, modelCallIndex) {
  assert.equal(response.status(), 200, response.ok() ? undefined : await response.text());
  const request = response.request();
  assert.equal(request.postDataJSON().text, turn.question);
  assert.equal(request.headers()["x-sejong-session-id"], binding.sessionId);
  assert.equal(request.headers()["x-sejong-generation"], binding.generation);
  const result = await response.json();
  assert.equal(result.requestId, request.postDataJSON().requestId);
  assert.equal(result.status, "approved");
  assert.equal(result.answer.text, turn.answer);
  assert.equal(modelPrompts.length, modelCallIndex + 1);
  const prompt = modelPrompts[modelCallIndex];
  assert.ok(prompt.includes("[사용자 질문]\n" + turn.question + "\n"));
  await chat(page).locator(".conversation-turn").filter({ hasText: turn.question }).getByText(turn.answer, { exact: true }).waitFor();
  return prompt;
}

async function askModel(page, binding, turn) {
  const before = modelPrompts.length;
  const [reply] = await Promise.all([page.waitForResponse(turnResponse), submitQuestion(page, turn.question)]);
  return verifyModelReply(page, reply, binding, turn, before);
}

async function assertArchivedTurns(b, expected) {
  const rows = await b.evaluate(readArchiveRows);
  assert.deepEqual(rows.map(row => row.turns.map(t => ({ question: t.question, answer: t.answer?.text, status: t.status }))),
    [expected.map(t => ({ ...t, status: "answered" }))]);
  await start(b); // History is accessible from inside a chat after reload.
  const archive = await list(b);
  const entries = archive.locator(".saved-chat-list button");
  await entries.getByText(expected[0].question, { exact: true }).waitFor();
  assert.equal(await entries.count(), 1);
  await entries.click();
  const articles = archive.getByRole("article");
  await articles.first().waitFor();
  assert.deepEqual(await articles.evaluateAll(nodes => nodes.map(node =>
    [...node.querySelectorAll(".history-message p")].map(p => p.textContent))),
    expected.map(t => [t.question, t.answer]));
}

async function assertCurrent(context, binding) {
  const response = await api(context, "/api/sessions/browser");
  assert.equal(response.status(), 200);
  const state = await response.json();
  assert.equal(state.session?.sessionId, binding.sessionId);
  assert.equal(state.generation, binding.generation);
}

test("inverted publication recovers the committed successor after the predecessor clears", { timeout: 60000 }, async () => {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const allowConfirmation = Promise.withResolvers(), allowCommit = Promise.withResolvers();
    const confirmHeld = Promise.withResolvers(), commitHeld = Promise.withResolvers();
    let predecessor;
    await a.route("**/api/sessions", async route => {
      const response = await route.fetch();
      predecessor = (await response.json()).sessionId;
      await route.fulfill({ response });
    }, { times: 1 });
    await a.route("**/api/sessions/browser", async route => {
      if (!predecessor) return route.continue();
      const response = await route.fetch();
      const state = await response.json();
      if (state.session?.sessionId === predecessor) {
        confirmHeld.resolve();
        await withinPhase(allowConfirmation.promise, "release of A confirmation", 45000);
      }
      await route.fulfill({ response });
    });
    const commits = await loseCommittedStart(b, async () => {
      commitHeld.resolve();
      await withinPhase(allowCommit.promise, "release of B commit", 45000);
    });
    try {
      await open(a);
      await button(a, "세종대왕 만나기").click();
      await withinPhase(confirmHeld.promise, "A waiting to publish", 12000);
      assert.equal(await chat(a).isVisible(), false);
      await open(b);
      await button(b, "세종대왕 만나기").click();
      await withinPhase(commitHeld.promise, "B prepared before A publishes", 12000); // B has reserved its start before A publishes.
      allowConfirmation.resolve();
      await chat(a).waitFor();
      const drawer = await list(a);
      await button(drawer, "모든 대화 기록 삭제").click();
      allowCommit.resolve();
      await b.getByRole("main").getByRole("alert").waitFor();
      const deleted = a.waitForResponse(r => r.request().method() === "DELETE" && r.url().endsWith("/api/sessions/current"));
      await button(drawer, "모두 삭제하기").click();
      const rejected = await deleted;
      assert.equal(rejected.request().headers()["x-sejong-session-id"], predecessor);
      assert.equal(rejected.status(), 409);
      await a.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
      const binding = await recoverCommittedStart(b, commits);
      assert.notEqual(binding.sessionId, predecessor);
      await assertCurrent(context, binding);
      await askModel(b, binding, modelTurns[2]);
    } finally {
      allowCommit.resolve();
      allowConfirmation.resolve();
    }
  });
});

for (const reloadDuringCleanup of [true, false]) test(
  `direct reload ${reloadDuringCleanup ? "during stalled" : "after"} clear retains exactly the crossing reply and its real follow-up`,
  { timeout: 60000 }, async () => withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    await open(a);
    await start(a);
    // Seed an explicitly archived predecessor record on both the old and new clients.
    await ask(a);
    await goHome(a);
    await start(a);
    const predecessor = (await (await api(context, "/api/sessions/browser")).json()).session.sessionId;
    const drawer = await list(a);
    await drawer.getByRole("button", { name: /훈민정음은 왜 만들었나요/ }).waitFor();
    await button(drawer, "모든 대화 기록 삭제").click();
    await button(drawer, "모두 삭제하기").waitFor();
    // Hold only the predecessor status lookup to model delayed session observation.
    const releaseObservation = Promise.withResolvers();
    await a.route("**/api/sessions/browser", async route => {
      await withinPhase(releaseObservation.promise, "release of background tab observation", 45000);
      await route.continue();
    });
    const releaseAnswer = Promise.withResolvers(), answerHeld = Promise.withResolvers();
    try {
      await open(b);
      const commits = await loseCommittedStart(b);
      await button(b, "세종대왕 만나기").click();
      await b.getByRole("main").getByRole("alert").waitFor();
      await b.reload();
      await waitForHome(b);
      const binding = await recoverCommittedStart(b, commits);
      assert.notEqual(binding.sessionId, predecessor);
      await assertCurrent(context, binding);
      const [old, crossing, followup] = modelTurns;
      await askModel(b, binding, old);
      await b.route("**/api/turns", async route => {
        const response = await route.fetch();
        answerHeld.resolve();
        await withinPhase(releaseAnswer.promise, "delivery of held Q2 response", 45000);
        await route.fulfill({ response });
      }, { times: 1 });
      const before = modelPrompts.length;
      await submitQuestion(b, crossing.question);
      await withinPhase(answerHeld.promise, "real Q2 server response before delivery", 12000);
      await stallConfirmedDeletion(a, b, predecessor);
      const finishClear = async () => {
        const deleted = a.waitForResponse(r => r.request().method() === "DELETE" && r.url().endsWith("/api/sessions/current"));
        await a.evaluate(() => window.releaseArchiveDelete());
        const rejected = await deleted;
        assert.equal(rejected.status(), 409);
        assert.equal(rejected.request().headers()["x-sejong-session-id"], predecessor);
        await a.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
      };
      if (!reloadDuringCleanup) {
        await finishClear();
        await chat(b).getByText(old.question, { exact: true }).waitFor({ state: "detached" });
      }
      const reply = b.waitForResponse(turnResponse);
      releaseAnswer.resolve(); // Q2's first answer reaches the UI after the delete click.
      await verifyModelReply(b, await reply, binding, crossing, before);
      const prompt = await askModel(b, binding, followup);
      assert.ok(prompt.includes(crossing.question) && prompt.includes(crossing.answer), "Q3 model prompt must contain the approved Q2 exchange");
      await b.reload(); // No Home, save, reset, or archive drawer action in the successor.
      await waitForHome(b);
      if (reloadDuringCleanup) await finishClear();
      await assertCurrent(context, binding);
      await b.unroute("**/api/sessions");
      await assertArchivedTurns(b, [crossing, followup]);
    } finally {
      releaseAnswer.resolve();
      releaseObservation.resolve();
      await a.evaluate(() => window.releaseArchiveDelete?.());
    }
  })
);

test("direct reload retains a retryable transport failure as a failed archive turn", async () => {
  await withContext(async context => {
    const page = await context.newPage();
    await open(page);
    await start(page);
    const { question } = modelTurns[1];
    await page.route("**/api/turns", route => route.abort("connectionreset"), { times: 1 });
    await submitQuestion(page, question);
    const failure = chat(page).locator(".conversation-turn").filter({ hasText: question }).getByRole("alert");
    const message = "답변을 가져오지 못했어요. 다시 시도해 주세요.";
    await failure.getByText(message, { exact: true }).waitFor();
    assert.ok(await button(failure, "다시 시도").isEnabled());
    await page.reload();
    await waitForHome(page);
    const rows = await page.evaluate(readArchiveRows);
    assert.deepEqual(rows.map(row => row.turns.map(t => [t.question, t.status, t.error?.retryable, t.answer])),
      [[[question, "failed", true, null]]]);
    await start(page);
    const archive = await list(page);
    await archive.getByRole("button").filter({ hasText: question }).click();
    await archive.getByRole("article").getByText(message, { exact: true }).waitFor();
  });
});

test("a sample chat accepts a new question after a live predecessor clears its old turns", async () => {
  await withSampleContext(async (context, sampleAddress) => {
    const live = await context.newPage(), sample = await context.newPage();
    await Promise.all([open(live, sampleAddress), open(sample, sampleAddress + "&sample=1")]);
    await Promise.all([live.waitForLoadState("networkidle"), sample.waitForLoadState("networkidle")]);
    await start(live);
    await ask(live);
    await start(sample);
    await chat(sample).getByText("예시 대화", { exact: true }).waitFor();
    const oldQuestion = "백성을 위해 어떤 일을 했나요?";
    await ask(sample, oldQuestion);
    const drawer = await list(live);
    await button(drawer, "모든 대화 기록 삭제").click();
    await button(drawer, "모두 삭제하기").click();
    await live.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
    await chat(sample).getByText(oldQuestion, { exact: true }).waitFor({ state: "detached" });
    assert.equal(await sample.getByRole("dialog", { name: "대화 시간이 만료되었어요" }).count(), 0);
    const question = "한글은 왜 만들었나요?";
    await submitQuestion(sample, question);
    await chat(sample).locator(".conversation-turn").filter({ hasText: question }).getByText(/^우리말이 중국말과 달라/).waitFor();
    assert.equal(await chat(sample).getByText(oldQuestion, { exact: true }).count(), 0);
  });
});

async function abortConfirmedClear(page, drawer) {
  // Abort the records transaction itself as it writes the scoped cutoff.
  // The prior reservation transaction has already committed on a separate connection.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, key, ...args) {
      const request = put.call(this, value, key, ...args);
      if (key === "clear-cutoff" && this.name === "meta" && this.transaction.db.name.endsWith(":sejong-chat-archive-v2")) {
        IDBObjectStore.prototype.put = put;
        window.abortedReservation = value.completedReservation;
        this.transaction.abort();
      }
      return request;
    };
  });
  await button(drawer, "모두 삭제하기").click();
  await drawer.getByRole("alert").filter({ hasText: "삭제를 완료하지 못했어요" }).waitFor();
  const aborted = await page.evaluate(() => window.abortedReservation);
  assert.ok(aborted.id);
  return aborted;
}

test("a hard reload offers an explicit retry of the original aborted delete without clearing the successor", { timeout: 45000 }, async () => {
  await withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const deletes = trackSessionDeletes(context);
    const readDelete = () => a.evaluate(async () => {
      const read = req => new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const db = await read(indexedDB.open("sejong-preview:/sejong-review:sejong-chat-archive-v2"));
      try {
        const meta = db.transaction("meta").objectStore("meta");
        const [reservations, cutoff] = await Promise.all([read(meta.get("delete-reservations")), read(meta.get("clear-cutoff"))]);
        return { reservations: reservations ?? [], cutoff };
      } finally { db.close(); }
    });
    await open(a);
    await start(a);
    const oldSession = await (await api(context, "/api/sessions/browser")).json();
    const target = { sessionId: oldSession.session.sessionId, generation: oldSession.generation };
    await ask(a);
    await open(b);
    const drawer = await list(a);
    await button(drawer, "모든 대화 기록 삭제").click();
    const aborted = await abortConfirmedClear(a, drawer);
    assert.equal(aborted.position.deletionId, aborted.id);
    assert.deepEqual(aborted.target, target);
    assert.deepEqual(await readDelete(), { reservations: [aborted], cutoff: undefined });
    await start(b);
    const next = await (await api(context, "/api/sessions/browser")).json();
    const binding = { sessionId: next.session.sessionId, generation: next.generation };
    assert.notEqual(binding.sessionId, target.sessionId);
    await askModel(b, binding, modelTurns[1]);

    const cdp = await context.newCDPSession(a);
    try {
      await Promise.all([a.waitForNavigation({ waitUntil: "domcontentloaded" }), cdp.send("Page.reload", { ignoreCache: true })]);
    } finally { await cdp.detach(); }
    await waitForHome(a);
    const retry = button(a, "삭제 마무리");
    await retry.waitFor();
    assert.deepEqual(deletes, []);
    assert.deepEqual(await readDelete(), { reservations: [aborted], cutoff: undefined });
    assert.deepEqual((await a.evaluate(readArchiveRows)).map(row => row.id).sort(), [target.sessionId, binding.sessionId].sort());
    await retryAgainstSuccessor(a, binding);
    assert.deepEqual(deletes, []);
    const confirmed = await readDelete();
    assert.deepEqual(confirmed.reservations, []);
    assert.deepEqual(confirmed.cutoff.completedReservation, aborted);
    assert.deepEqual(confirmed.cutoff.position, aborted.position);
    assert.equal(confirmed.cutoff.targetSessionId, target.sessionId);
    await assertCurrent(context, binding);
    await b.reload();
    await waitForHome(b);
    await assertArchivedTurns(b, [modelTurns[1]]);
  });
});

async function startWithBinding(page) {
  const [response] = await Promise.all([page.waitForResponse(isStart), start(page)]);
  assert.equal(response.status(), 201);
  const { sessionId, generation } = await response.json();
  assert.ok(sessionId && generation);
  return { sessionId, generation };
}

async function assertSavedExchanges(page, expected) {
  const rows = await page.evaluate(readArchiveRows);
  const actual = rows.map(row => [row.id, row.turns.map(t => [t.question, t.answer?.text, t.status])]);
  const wanted = expected.map(([binding, turn]) => [binding.sessionId, [[turn.question, turn.answer, "answered"]]]);
  const byId = ([left], [right]) => left.localeCompare(right);
  assert.deepEqual(actual.sort(byId), wanted.sort(byId));
}

const isSessionDelete = request => request.method() === "DELETE" && request.url() === origin + prefix + "/api/sessions/current";

async function finishPredecessorClear(page, binding, confirm) {
  const [response] = await Promise.all([page.waitForResponse(r => isSessionDelete(r.request())), confirm()]);
  const headers = response.request().headers();
  assert.equal(headers["x-sejong-session-id"], binding.sessionId);
  assert.equal(headers["x-sejong-generation"], binding.generation);
  assert.equal(response.status(), 409);
  await page.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
}

test("a confirmed clear retains the answered session after 32 empty starts evict its start receipt", { timeout: 90000 }, () => withContext(async context => {
  const a = await context.newPage(), b = await context.newPage();
  const [old, saved, followup] = modelTurns;
  await open(a);
  const target = await startWithBinding(a);
  await askModel(a, target, old);
  const drawer = await list(a);
  await button(drawer, "모든 대화 기록 삭제").click();
  await open(b);
  try {
    await stallConfirmedDeletion(a, b, target.sessionId);
    const answered = await startWithBinding(b);
    await askModel(b, answered, saved);
    await goHome(b);
    const emptyStarts = [];
    for (let i = 0; i < 32; i++) {
      emptyStarts.push(await startWithBinding(b));
      if (i < 31) await goHome(b);
    }
    const latest = emptyStarts.at(-1);
    const emptyIds = emptyStarts.map(start => start.sessionId);
    assert.equal(new Set([target.sessionId, answered.sessionId, ...emptyIds]).size, 34);
    const retainedIds = await b.evaluate(async () => {
      const read = req => new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const db = await read(indexedDB.open("sejong-preview:/sejong-review:sejong-chat-archive-v2"));
      try {
        const positions = await read(db.transaction("meta").objectStore("meta").get("accepted-start-positions"));
        return positions.map(entry => entry.sessionId);
      } finally { db.close(); }
    });
    assert.deepEqual(retainedIds.toSorted(), emptyIds.toSorted(), "only the 32 empty starts remain in the receipt cache");
    await assertSavedExchanges(b, [[target, old], [answered, saved]]);
    await finishPredecessorClear(a, target, () => a.evaluate(() => window.releaseArchiveDelete()));
    await assertCurrent(context, latest);
    await assertSavedExchanges(b, [[answered, saved]]);
    await askModel(b, latest, followup);
    await b.reload();
    await waitForHome(b);
    await assertCurrent(context, latest);
    await assertSavedExchanges(b, [[answered, saved], [latest, followup]]);
    await start(b);
    const archive = await list(b);
    for (const turn of [saved, followup]) {
      await archive.getByRole("button").filter({ hasText: turn.question }).click();
      const article = archive.getByRole("article");
      await article.getByText(turn.answer, { exact: true }).waitFor();
      assert.equal(await article.count(), 1);
      assert.equal(await article.getByText(turn.question, { exact: true }).count(), 1);
      await button(archive, "목록으로").click();
    }
    assert.equal(await archive.locator(".saved-chat-list button").count(), 2);
  } finally { await a.evaluate(() => window.releaseArchiveDelete?.()); }
}));

function trackSessionDeletes(context) {
  const deletes = [];
  context.on("request", request => {
    if (isSessionDelete(request)) deletes.push({
      sessionId: request.headers()["x-sejong-session-id"],
      generation: request.headers()["x-sejong-generation"],
    });
  });
  return deletes;
}

async function controlArchiveNotifications(page) {
  await page.addInitScript(() => {
    // Use the app's storage-event fallback and hold notification/resume reads only
    // while the background tab still displays its original confirmation.
    Object.defineProperty(window, "BroadcastChannel", { configurable: true, value: undefined });
    window.addEventListener("storage", event => {
      if (window.holdClearNotice && event.key?.endsWith(":sejong-archive-change")) {
        if (event.newValue?.startsWith("archive:")) window.sawWithheldClear = true;
        event.stopImmediatePropagation();
      }
    }, true);
    window.addEventListener("focus", event => {
      if (window.holdClearNotice) event.stopImmediatePropagation();
    }, true);
  });
}

async function reloadHome(page) {
  await page.reload();
  await waitForHome(page);
}

async function failArchiveListReads(page) {
  await page.evaluate(() => {
    const getAll = IDBObjectStore.prototype.getAll;
    window.failedListReads = 0;
    window.restoreListReads = () => { IDBObjectStore.prototype.getAll = getAll; };
    IDBObjectStore.prototype.getAll = function (...args) {
      const request = getAll.apply(this, args);
      if (this.name === "chats" && this.transaction.db.name.endsWith(":sejong-chat-archive-v2")) {
        window.failedListReads++;
        this.transaction.abort();
      }
      return request;
    };
  });
}

for (const [scenario, title] of [
  ["notified", "the incoming snapshot dismisses the second confirmation"],
  ["withheld", "a stale confirm click refreshes the drawer"],
  ["retry-list", "a stale confirm with a failed list read recovers via the retry button"],
  ["reopen-detail", "a remote clear with a failed list read hides the selected detail until reopen"],
]) test(`overlapping clear confirmations: ${title}`, { timeout: 45000 }, () => withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const [old, before, followup] = modelTurns;
    const deletes = trackSessionDeletes(context);
    const withheld = scenario === "withheld" || scenario === "retry-list";
    const failedRead = scenario === "retry-list" || scenario === "reopen-detail";
    if (withheld) await controlArchiveNotifications(b);
    await open(a);
    const target = await startWithBinding(a);
    await askModel(a, target, old);
    const first = await list(a);
    await button(first, "모든 대화 기록 삭제").click();
    await button(first, "모두 삭제하기").waitFor();

    const resume = Promise.withResolvers();
    await a.route("**/api/sessions/browser", async route => {
      await withinPhase(resume.promise, "release predecessor session observation", 35000);
      await route.continue().catch(() => {});
    });
    try {
      await open(b);
      const active = await startWithBinding(b);
      assert.notEqual(active.sessionId, target.sessionId);
      await askModel(b, active, before);
      const second = await list(b);
      for (const turn of [old, before]) await second.getByRole("button").filter({ hasText: turn.question }).waitFor();
      const confirm = button(second, "모두 삭제하기");
      if (scenario === "reopen-detail") {
        await second.getByRole("button").filter({ hasText: old.question }).click();
        await second.getByText(old.answer, { exact: true }).waitFor();
      } else {
        await button(second, "모든 대화 기록 삭제").click();
        await confirm.waitFor();
      }
      if (withheld) await b.evaluate(() => { window.holdClearNotice = true; });
      if (failedRead) await failArchiveListReads(b);
      await finishPredecessorClear(a, target, () => button(first, "모두 삭제하기").click());
      if (withheld) {
        await b.waitForFunction(() => window.sawWithheldClear);
        assert.ok(await confirm.isVisible());
        assert.equal(await second.locator(".saved-chat-list button").count(), 2);
        await confirm.click();
      }
      if (failedRead) {
        await b.waitForFunction(() => window.failedListReads > 0);
        await second.getByText("이전 대화 목록을 불러오지 못했어요.", { exact: true }).waitFor();
        const retryList = button(second, "목록 다시 불러오기");
        await retryList.waitFor();
        assert.equal(await second.getByRole("article").count(), 0);
        assert.equal(await second.locator(".saved-chat-list button").count(), 0);
        await b.evaluate(() => window.restoreListReads());
        if (scenario === "retry-list") await retryList.click();
        else {
          await button(second, "닫기").click();
          await list(b);
        }
      } else {
        await second.getByRole("alert").filter({ hasText: /다른 (탭|화면).*삭제|이미.*삭제/ }).waitFor();
      }
      await second.getByText("보관된 대화가 없어요", { exact: true }).waitFor();
      await confirm.waitFor({ state: "detached" });
      assert.ok(await button(second, "모든 대화 기록 삭제").isEnabled());
      assert.equal(await second.locator(".saved-chat-list button").count(), 0);
      if (!failedRead) {
        await button(second, "모든 대화 기록 삭제").click();
        await confirm.waitFor();
        assert.equal(await second.getByRole("alert").count(), 0);
        await button(second, "취소").click();
      }
      if (withheld) await b.evaluate(() => { window.holdClearNotice = false; });
      await assertCurrent(context, active);
      await button(second, "닫기").click();
      if (scenario === "notified") {
        await button(b, "새 대화").click();
        const resetDialog = b.getByRole("dialog").filter({ hasText: "지금 대화를 보관하고" });
        await resetDialog.waitFor();
        assert.equal(await resetDialog.getByRole("alert").count(), 0);
        await button(resetDialog, "계속 대화하기").click();
      }
      await askModel(b, active, followup);
      await b.reload();
      await waitForHome(b);
      await assertCurrent(context, active);
      await assertArchivedTurns(b, [followup]);
      assert.deepEqual(deletes, [target]);
    } finally { resume.resolve(); }
  })
);

for (const scenario of [
  "original retry with successor confirmation open",
  "original retry after successor reload",
  "competing clear invalidates home retry",
  "competing clear before a missed-notification retry",
]) test(`interrupted clear: ${scenario}`, { timeout: 45000 }, () => withContext(async context => {
  const owner = await context.newPage(), successor = await context.newPage();
  const [old, next, followup] = modelTurns;
  const deletes = trackSessionDeletes(context);
  const missed = scenario === "competing clear before a missed-notification retry";
  if (missed) await controlArchiveNotifications(owner);
  await open(owner);
  const original = await startWithBinding(owner);
  await askModel(owner, original, old);
  const first = await list(owner);
  await button(first, "모든 대화 기록 삭제").click();
  assert.deepEqual((await abortConfirmedClear(owner, first)).target, original);
  await reloadHome(owner);
  const retry = button(owner, "삭제 마무리");
  await retry.waitFor();

  await open(successor);
  const second = await startWithBinding(successor);
  await askModel(successor, second, next);
  const drawer = await list(successor);
  await button(drawer, "모든 대화 기록 삭제").click();
  const confirm = button(drawer, "모두 삭제하기");
  await confirm.waitFor();
  assert.deepEqual(deletes, []);

  if (scenario.startsWith("original retry")) {
    const reloadFirst = scenario === "original retry after successor reload";
    if (reloadFirst) {
      await button(drawer, "취소").click();
      await button(drawer, "닫기").click();
      await askModel(successor, second, followup);
      await list(successor);
      await button(drawer, "모든 대화 기록 삭제").click();
      await confirm.waitFor();
      await reloadHome(successor);
    }
    await retryAgainstSuccessor(owner, second);
    if (!reloadFirst) {
      await confirm.waitFor({ state: "detached" });
      await drawer.getByRole("button").filter({ hasText: next.question }).waitFor();
      assert.equal(await drawer.locator(".saved-chat-list button").count(), 1);
      await button(drawer, "닫기").click();
      await askModel(successor, second, followup);
    }
    await reloadHome(successor);
    await assertCurrent(context, second);
    await assertArchivedTurns(successor, [next, followup]);
    assert.deepEqual(deletes, []);
  } else {
    if (missed) await owner.evaluate(() => { window.holdClearNotice = true; });
    await confirm.click();
    await successor.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
    const live = await startWithBinding(successor);
    await askModel(successor, live, followup);
    if (missed) {
      await owner.waitForFunction(() => window.sawWithheldClear);
      await retry.click();
      await owner.evaluate(() => { window.holdClearNotice = false; });
    } else {
      await owner.bringToFront();
      await owner.evaluate(() => window.dispatchEvent(new Event("focus")));
    }
    await retry.waitFor({ state: "detached" });
    await reloadHome(owner);
    await reloadHome(successor);
    await assertCurrent(context, live);
    await assertSavedExchanges(owner, [[live, followup]]);
    await assertArchivedTurns(successor, [followup]);
    assert.equal(await retry.count(), 0);
    assert.deepEqual(deletes, [second]);
  }
}));

test("archive refresh hides completed cleanup even when reading the chats fails", { timeout: 45000 }, () => withContext(async context => {
  const owner = await context.newPage(), survivor = await context.newPage();
  const deletes = trackSessionDeletes(context);
  await open(owner);
  const original = await startWithBinding(owner);
  await askModel(owner, original, modelTurns[0]);
  const first = await list(owner);
  await button(first, "모든 대화 기록 삭제").click();

  // Keep the predecessor open until its real cleanup response arrives.
  const observe = Promise.withResolvers(), cleanup = Promise.withResolvers();
  await owner.route("**/api/sessions/browser", async route => {
    await observe.promise;
    await route.continue().catch(() => {});
  });
  await owner.route("**/api/sessions/current", async route => {
    if (route.request().method() !== "DELETE") return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 409);
    await cleanup.promise;
    await route.fulfill({ response });
  });
  try {
    await open(survivor);
    const live = await startWithBinding(survivor);
    await askModel(survivor, live, modelTurns[1]);
    const drawer = await list(survivor);
    await button(first, "모두 삭제하기").click();
    const finish = button(survivor, "삭제 마무리");
    await finish.waitFor();
    await failArchiveListReads(survivor);
    await survivor.evaluate(() => window.dispatchEvent(new Event("focus")));
    const reloadList = button(drawer, "목록 다시 불러오기");
    await reloadList.waitFor();
    assert.ok(await finish.isVisible(), "a failed list read must keep genuine cleanup available");
    cleanup.resolve();
    await owner.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();

    await reloadList.waitFor();
    await finish.waitFor({ state: "detached", timeout: 3500 });
    assert.equal(await drawer.locator("article, .saved-chat-list button").count(), 0);
    await survivor.evaluate(() => window.restoreListReads());
    await reloadList.click();
    await drawer.getByText("보관된 대화가 없어요", { exact: true }).waitFor();
    await button(drawer, "닫기").click();
    await askModel(survivor, live, modelTurns[2]);
    await reloadHome(survivor);
    await assertCurrent(context, live);
    await assertArchivedTurns(survivor, [modelTurns[2]]);
    assert.deepEqual(deletes, [original]);
  } finally { cleanup.resolve(); observe.resolve(); }
}));

// Observe a real application read, including its transaction completion and the following render.
async function observeNextArchiveListRead(page) {
  await page.evaluate(() => {
    const getAll = IDBObjectStore.prototype.getAll;
    window.archiveListRendered = false;
    IDBObjectStore.prototype.getAll = function (...args) {
      const request = getAll.apply(this, args);
      if (this.name === "chats" && this.transaction.db.name.endsWith(":sejong-chat-archive-v2")) {
        IDBObjectStore.prototype.getAll = getAll;
        this.transaction.addEventListener("complete", () => requestAnimationFrame(() =>
          requestAnimationFrame(() => { window.archiveListRendered = true; })));
      }
      return request;
    };
  });
}

test("archive refresh preserves keyboard focus on a surviving detail control", { timeout: 45000 }, () => withContext(async context => {
  const reader = await context.newPage(), writer = await context.newPage();
  await open(reader);
  const original = await startWithBinding(reader);
  await askModel(reader, original, modelTurns[0]);
  const resume = Promise.withResolvers();
  await reader.route("**/api/sessions/browser", async route => {
    await resume.promise;
    await route.continue().catch(() => {});
  });
  try {
    await open(writer);
    const live = await startWithBinding(writer);
    const drawer = await list(reader);
    await drawer.getByRole("button").filter({ hasText: modelTurns[0].question }).click();
    const back = button(drawer, "목록으로");
    await back.focus();
    assert.ok(await back.evaluate(element => element === document.activeElement));
    await observeNextArchiveListRead(reader);
    await askModel(writer, live, modelTurns[1]);
    await reader.waitForFunction(() => window.archiveListRendered);
    await drawer.getByText(modelTurns[0].answer, { exact: true }).waitFor();
    assert.ok(await back.evaluate(element => element === document.activeElement), "the refreshed detail must keep keyboard focus");
    await reader.keyboard.press("Enter");
    const row = drawer.getByRole("button").filter({ hasText: modelTurns[1].question });
    await row.focus();
    await observeNextArchiveListRead(reader);
    await askModel(writer, live, modelTurns[2]);
    await reader.waitForFunction(() => window.archiveListRendered);
    await row.waitFor();
    assert.ok(await row.evaluate(element => element === document.activeElement), "the updated chat row must keep keyboard focus");
    await reader.keyboard.press("Enter");
    await drawer.getByText(modelTurns[2].answer, { exact: true }).waitFor();
  } finally { resume.resolve(); }
}));

test("archive refresh preserves a deletion failure notice when a record is unreadable", { timeout: 45000 }, () => withContext(async context => {
  const page = await context.newPage();
  await open(page);
  const original = await startWithBinding(page);
  await askModel(page, original, modelTurns[0]);
  const drawer = await list(page);
  await page.evaluate(async () => {
    const open = indexedDB.open("sejong-preview:/sejong-review:sejong-chat-archive-v2");
    const db = await new Promise((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction("chats", "readwrite");
        tx.objectStore("chats").put({ id: "malformed-row" });
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  });
  await button(drawer, "모든 대화 기록 삭제").click();
  await abortConfirmedClear(page, drawer);
  await observeNextArchiveListRead(page);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => window.archiveListRendered);
  assert.ok(await drawer.getByText(/삭제를 완료하지 못했어요/).isVisible(), "refresh must preserve the actionable deletion error");
  assert.ok(await button(page, "삭제 마무리").isVisible());
  await drawer.getByRole("button").filter({ hasText: modelTurns[0].question }).waitFor();

  await button(drawer, "취소").click();
  await button(page, "삭제 마무리").waitFor({ state: "detached" });
  await observeNextArchiveListRead(page);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => window.archiveListRendered);
  assert.ok(!(await drawer.getByText(/삭제를 완료하지 못했어요/).isVisible()), "cancelling must dismiss the deletion error");
  assert.ok(await drawer.getByText("읽을 수 없는 기록을 제외하고 표시했어요.", { exact: true }).isVisible());
  await drawer.getByRole("button").filter({ hasText: modelTurns[0].question }).waitFor();
}));

async function holdArchiveListResult(page) {
  await page.evaluate(() => {
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      const request = getAll.apply(this, args);
      const tx = this.transaction;
      if (this.name === "chats" && tx.db.name.endsWith(":sejong-chat-archive-v2")) {
        IDBObjectStore.prototype.getAll = getAll;
        const complete = tx.oncomplete;
        // Hold delivery to the UI, not the transaction or another tab's writes.
        tx.oncomplete = event => {
          window.releaseArchiveListResult = () => {
            window.releaseArchiveListResult = undefined;
            complete.call(tx, event);
          };
        };
      }
      return request;
    };
  });
}

async function observeArchivedAnswer(page, answer) {
  await page.evaluate(answer => {
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      const request = getAll.apply(this, args);
      const tx = this.transaction;
      if (this.name === "chats" && tx.db.name.endsWith(":sejong-chat-archive-v2")) {
        tx.addEventListener("complete", () => {
          if (!request.result.some(row => row.turns.some(turn => turn.answer?.text === answer))) return;
          IDBObjectStore.prototype.getAll = getAll;
          requestAnimationFrame(() => requestAnimationFrame(() => { window.appliedArchivedAnswer = true; }));
        });
      }
      return request;
    };
  }, answer);
}

for (const checkpoint of ["pending receipts", "final status", "cleanup completed in the other tab"]) {
  test(`a response saved during deletion retry does not interrupt ${checkpoint}`, { timeout: 45000 }, () => withContext(async context => {
    const owner = await context.newPage(), survivor = await context.newPage();
    const deletes = trackSessionDeletes(context);
    await open(owner);
    const old = await startWithBinding(owner);
    await askModel(owner, old, modelTurns[0]);
    const drawer = await list(owner);
    await button(drawer, "모든 대화 기록 삭제").click();

    const observe = Promise.withResolvers(), deliverCleanup = Promise.withResolvers();
    await owner.route("**/api/sessions/browser", async route => {
      await observe.promise;
      await route.continue().catch(() => {});
    });
    try {
      await open(survivor);
      const live = await startWithBinding(survivor);
      await owner.route("**/api/sessions/current", route => route.abort("failed"), { times: 1 });
      await button(drawer, "모두 삭제하기").click();
      await owner.getByText(/기록을 삭제했어요\. 남은 정리는/).waitFor();
      await owner.unroute("**/api/sessions/browser");
      observe.resolve();
      await reloadHome(owner);
      const retry = button(owner, "삭제 마무리");
      await retry.waitFor();
      await observeNextArchiveListRead(owner);
      await owner.evaluate(() => window.dispatchEvent(new Event("focus")));
      await owner.waitForFunction(() => window.archiveListRendered);

      if (checkpoint === "final status") {
        const statusRead = Promise.withResolvers();
        await owner.route("**/api/sessions/browser", async route => {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          const state = await response.json();
          assert.equal(state.session?.sessionId, live.sessionId);
          assert.equal(state.generation, live.generation);
          statusRead.resolve();
          await deliverCleanup.promise;
          await route.fulfill({ response });
        }, { times: 1 });
        await retry.click();
        await withinPhase(statusRead.promise, "retry verified the replacement on the server");
        await holdArchiveListResult(owner);
        deliverCleanup.resolve();
      } else {
        await holdArchiveListResult(owner);
        await retry.click();
      }

      await owner.waitForFunction(() => !!window.releaseArchiveListResult);
      if (checkpoint === "cleanup completed in the other tab") {
        const otherRetry = button(survivor, "삭제 마무리");
        await otherRetry.click();
        await otherRetry.waitFor({ state: "detached" });
        assert.deepEqual(deletes, [old]);
      }
      await observeArchivedAnswer(owner, modelTurns[1].answer);
      await askModel(survivor, live, modelTurns[1]);
      await owner.waitForFunction(() => window.appliedArchivedAnswer);
      await owner.evaluate(() => window.releaseArchiveListResult());
      const done = owner.getByText("대화 기록 삭제를 마쳤어요.", { exact: true });
      const error = owner.getByText("삭제 상태를 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.", { exact: true });
      await done.or(error).waitFor();
      assert.ok(await done.isVisible(), "one click must complete the original delete and report success");
      await retry.waitFor({ state: "detached" });

      await askModel(survivor, live, modelTurns[2]);
      await Promise.all([reloadHome(owner), reloadHome(survivor)]);
      assert.equal(await retry.count(), 0);
      await assertCurrent(context, live);
      await assertArchivedTurns(survivor, modelTurns.slice(1));
      assert.deepEqual(deletes, [old]);
    } finally {
      observe.resolve();
      deliverCleanup.resolve();
      await owner.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
    }
  }));
}

test("keyboard focus moves to an available archive control if the current one is disabled", { timeout: 45000 }, () => withContext(async context => {
  const page = await context.newPage();
  await open(page);
  await askModel(page, await startWithBinding(page), modelTurns[0]);
  const drawer = await list(page);
  const row = drawer.getByRole("button").filter({ hasText: modelTurns[0].question });
  await row.waitFor();
  const clear = button(drawer, "모든 대화 기록 삭제");
  await clear.focus();
  assert.ok(await clear.evaluate(element => element === document.activeElement));
  await failArchiveListReads(page);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const reload = button(drawer, "목록 다시 불러오기");
  await reload.waitFor();
  assert.ok(await clear.isDisabled());
  assert.ok(await reload.evaluate(element => element === document.activeElement), "focus must reach the available list retry");
  await page.evaluate(() => window.restoreListReads());
  await page.keyboard.press("Enter");
  await row.waitFor();
  const close = button(drawer, "닫기");
  assert.ok(await close.evaluate(element => element === document.activeElement));

  await row.focus();
  await holdArchiveListResult(page);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => !!window.releaseArchiveListResult);
  await close.focus();
  await page.evaluate(() => window.releaseArchiveListResult());
  await row.waitFor();
  assert.ok(await close.evaluate(element => element === document.activeElement), "refresh must preserve focus the user moved");
}));

for (const [scenario, listRecovers, legacyReplacement] of [
  ["list restored", true, false], ["list unavailable", false, false], ["replacement initialized by an old tab", false, true],
]) {
  test(`a metadata-only tab drops completed retries after the archive resets (${scenario})`, { timeout: 45000 }, () => withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const deletes = trackSessionDeletes(context);
    await open(a);
    const original = await startWithBinding(a);
    await askModel(a, original, modelTurns[0]);
    const drawer = await list(a);
    await button(drawer, "모든 대화 기록 삭제").click();
    await a.route("**/api/sessions/current", route => route.abort("failed"), { times: 1 });
    await button(drawer, "모두 삭제하기").click();
    await a.getByText(/기록을 삭제했어요\. 남은 정리는/).waitFor();
    await b.addInitScript(() => {
      const getAll = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function (...args) {
        const req = getAll.apply(this, args);
        if (this.name === "chats" && this.transaction.db.name.endsWith(":sejong-chat-archive-v2")) this.transaction.abort();
        return req;
      };
      window.restoreListReads = () => { IDBObjectStore.prototype.getAll = getAll; };
    });
    await open(b);
    const retry = button(b, "삭제 마무리");
    await retry.waitFor(); // B learned about the old receipt using the fallback only.
    if (legacyReplacement) {
      // Neither tab can create an order while the current tab's list reads are unavailable.
      await failArchiveListReads(a);
      await replaceBrowserArchive(a, []);
    } else {
      await a.evaluate(() => new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase("sejong-preview:/sejong-review:sejong-chat-archive-v2");
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      }));
      // Let the other tab initialize the new database while B still cannot read rows.
      await observeNextArchiveListRead(a);
      await a.evaluate(() => window.dispatchEvent(new Event("focus")));
      await a.waitForFunction(() => window.archiveListRendered);
    }
    if (listRecovers) await b.evaluate(() => window.restoreListReads());
    await b.evaluate(() => window.dispatchEvent(new Event("focus")));
    let stale = false;
    try { await retry.waitFor({ state: "detached", timeout: 3000 }); }
    catch { stale = await retry.isVisible(); }
    if (stale) {
      await retry.click();
      await b.getByText("삭제 상태를 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.", { exact: true }).waitFor();
    }
    const state = await b.evaluate(async () => {
      const read = req => new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const db = await read(indexedDB.open("sejong-preview:/sejong-review:sejong-chat-archive-v2"));
      try {
        const meta = db.transaction("meta").objectStore("meta");
        const archive = await read(meta.get("archive"));
        return archive.pendingDeletions.length;
      } finally { db.close(); }
    });
    assert.equal(state, 0);
    assert.deepEqual(deletes, [original]);
    await reloadHome(b);
    assert.equal(await retry.count(), 0);
    assert.equal(stale, false, "successful empty archive read should remove an obsolete retry");
  }));
}

test("cancelling a legacy clear preserves an unrelated list error", { timeout: 60000 }, async () => {
  const legacy = await launchFixture(false, "");
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await open(page, legacy.address);
    await start(page);
    await page.evaluate(() => localStorage.setItem("sejong-chat-history-v1", "{"));
    const drawer = await list(page);
    const readError = drawer.getByText("이 브라우저의 이전 대화를 읽지 못했어요.", { exact: true });
    await readError.waitFor();
    await button(drawer, "모든 대화 기록 삭제").click();
    await button(drawer, "취소").click();
    const retained = await readError.isVisible();
    const raw = await page.evaluate(() => localStorage.getItem("sejong-chat-history-v1"));
    assert.equal(raw, "{");
    assert.ok(retained, "cancel must preserve the unrelated read error");
    assert.equal(await drawer.getByText("보관된 대화가 없어요", { exact: true }).count(), 0);
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });
    await button(page, "새 대화").click();
    const next = page.getByRole("dialog").filter({ hasText: "지금 대화를 보관하고" });
    await next.waitFor();
    assert.equal(await next.getByText("이 브라우저의 이전 대화를 읽지 못했어요.", { exact: true }).count(), 0);
  } finally { await context.close(); }
});

test("Escape dismisses a failed-delete message before the next chat prompt", { timeout: 45000 }, () => withContext(async context => {
  const page = await context.newPage();
  await open(page);
  await askModel(page, await startWithBinding(page), modelTurns[0]);
  const drawer = await list(page);
  await button(drawer, "모든 대화 기록 삭제").click();
  await abortConfirmedClear(page, drawer);
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  await button(page, "새 대화").click();
  const next = page.getByRole("dialog").filter({ hasText: "지금 대화를 보관하고" });
  await next.waitFor();
  assert.ok(!(await next.getByText(/삭제를 완료하지 못했어요/).isVisible()));
}));

test("a late read-only quota fallback cannot restore deleted records", { timeout: 60000 }, () => withContext(async context => {
  const reader = await context.newPage(), writer = await context.newPage();
  const [old, fresh, next] = modelTurns;
  await open(reader);
  await askModel(reader, await startWithBinding(reader), old);
  const drawer = await list(reader);
  await drawer.getByRole("button").filter({ hasText: old.question }).waitFor();
  const [row] = await reader.evaluate(readArchiveRows);

  await reader.evaluate(async row => {
    const name = "sejong-preview:/sejong-review:sejong-chat-archive-v2";
    const read = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await read(indexedDB.deleteDatabase(name));
    const open = indexedDB.open(name, 5);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("chats", { keyPath: "id" }).put(row);
      open.result.createObjectStore("meta").put({
        generation: crypto.randomUUID(), migrationSkipped: 0, revision: 0, pendingDeletions: [],
      }, "archive");
    };
    (await read(open)).close();

    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, key) {
      if (this.name === "meta" && key === "operation-order") throw new DOMException("Storage full", "QuotaExceededError");
      return put.call(this, value, key);
    };
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function(...args) {
      const req = getAll.apply(this, args);
      const tx = this.transaction;
      if (this.name === "chats" && tx.mode === "readonly" && tx.db.name === name) {
        IDBObjectStore.prototype.getAll = getAll;
        IDBObjectStore.prototype.put = put;
        const complete = tx.oncomplete;
        // Release the readonly snapshot only after the writer has published a clear.
        tx.oncomplete = event => {
          window.fallbackWasHoldingOldRow = req.result.some(record => record.id === row.id);
          window.releaseQuotaFallback = () => {
            window.releaseQuotaFallback = undefined;
            complete.call(tx, event);
          };
        };
      }
      return req;
    };
    window.dispatchEvent(new Event("focus"));
  }, row);

  try {
    await reader.waitForFunction(() => window.fallbackWasHoldingOldRow && !!window.releaseQuotaFallback);
    await open(writer);
    await start(writer);
    const history = await list(writer);
    await history.getByRole("button").filter({ hasText: old.question }).waitFor();
    await button(history, "모든 대화 기록 삭제").click();
    await button(history, "모두 삭제하기").click();
    await writer.getByText("모든 대화 기록을 삭제했어요.", { exact: true }).waitFor();
    const live = await startWithBinding(writer);
    await askModel(writer, live, fresh);

    const hasListedQuestion = (question) => reader.waitForFunction(text =>
      [...document.querySelectorAll(".saved-chat-list button")].some(entry => entry.textContent.includes(text)), question);
    await hasListedQuestion(fresh.question);
    await reader.evaluate(() => window.releaseQuotaFallback());
    await reader.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(!(await drawer.locator(".saved-chat-list button").allTextContents()).some(text => text.includes(old.question)));
    await askModel(writer, live, next);
    await reader.waitForFunction(text =>
      [...document.querySelectorAll(".saved-chat-list button")].some(entry =>
        entry.textContent.includes(text) && entry.querySelector("small")?.textContent.includes("2개 질문")), fresh.question);
    await reloadHome(writer);
    await assertCurrent(context, live);
    await assertArchivedTurns(writer, [fresh, next]);
  } finally { await reader.evaluate(() => window.releaseQuotaFallback?.()).catch(() => {}); }
}));

async function replaceBrowserArchive(page, legacyRows) {
  await page.evaluate(rows => new Promise((resolve, reject) => {
    const name = "sejong-preview:/sejong-review:sejong-chat-archive-v2";
    const deleted = indexedDB.deleteDatabase(name);
    deleted.onerror = () => reject(deleted.error);
    deleted.onsuccess = () => {
      const opened = indexedDB.open(name, 5);
      opened.onerror = () => reject(opened.error);
      opened.onupgradeneeded = () => {
        const chats = opened.result.createObjectStore("chats", { keyPath: "id" });
        for (const row of rows) chats.put(row);
        opened.result.createObjectStore("meta").put({
          generation: crypto.randomUUID(), migrationSkipped: 0, revision: rows.length ? 1 : 0, pendingDeletions: [],
        }, "archive");
      };
      opened.onsuccess = () => { opened.result.close(); resolve(); };
    };
  }), legacyRows);
}

test("the landing page opens older saved chats even when the first order write fails", { timeout: 45000 }, () => withContext(async context => {
  const oldTab = await context.newPage(), reader = await context.newPage();
  await open(oldTab);
  const original = await startWithBinding(oldTab);
  const [saved] = modelTurns;
  await askModel(oldTab, original, saved);
  const [row] = await oldTab.evaluate(readArchiveRows);
  await replaceBrowserArchive(oldTab, [row]);
  await reader.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === "meta" && key === "operation-order") {
        window.rejectedOrderWrites = (window.rejectedOrderWrites || 0) + 1;
        throw new DOMException("Storage full", "QuotaExceededError");
      }
      return put.call(this, value, key);
    };
  });
  await reader.setViewportSize({ width: 390, height: 844 });
  await open(reader);
  await reader.waitForFunction(() => window.rejectedOrderWrites > 0);
  const history = button(reader, "이전 대화");
  await history.waitFor({ timeout: 3000 });
  await history.click();
  const drawer = visibleArchive(reader);
  await drawer.getByRole("button").filter({ hasText: saved.question }).click();
  await drawer.getByText(saved.answer, { exact: true }).waitFor();
  await reader.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  assert.ok(await history.evaluate(element => element === document.activeElement));
  assert.ok(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await assertCurrent(context, original);
  await assertSavedExchanges(reader, [[original, saved]]);

  await failArchiveListReads(oldTab);
  await replaceBrowserArchive(oldTab, []);
  await history.click();
  await drawer.getByText("보관된 대화가 없어요", { exact: true }).waitFor();
  assert.equal(await drawer.locator(".saved-chat-list button").count(), 0);
  assert.deepEqual(await reader.evaluate(readArchiveRows), []);
}));

test("an older first full read cannot retire the replacement or show erased records", { timeout: 45000 }, () => withContext(async context => {
  const writer = await context.newPage(), reader = await context.newPage();
  const [old, fresh, followup] = modelTurns;
  await open(writer);
  await askModel(writer, await startWithBinding(writer), old);
  await reader.addInitScript(() => {
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      const request = getAll.apply(this, args);
      const tx = this.transaction;
      if (this.name === "chats" && tx.db.name.endsWith(":sejong-chat-archive-v2")) {
        IDBObjectStore.prototype.getAll = getAll;
        const complete = tx.oncomplete;
        tx.oncomplete = event => {
          window.firstReadRows = request.result.map(row => row.title);
          window.releaseFirstRead = () => {
            window.releaseFirstRead = undefined;
            complete.call(tx, event);
          };
        };
      }
      return request;
    };
  });
  await open(reader);
  await reader.waitForFunction(() => !!window.releaseFirstRead);
  assert.deepEqual(await reader.evaluate(() => window.firstReadRows), [old.question]);
  try {
    await replaceBrowserArchive(writer, []);
    await reloadHome(writer);
    const replacement = await startWithBinding(writer);
    await askModel(writer, replacement, fresh);
    const live = await startWithBinding(reader);
    let drawer = await list(reader);
    await drawer.getByRole("button").filter({ hasText: fresh.question }).waitFor();
    await reader.evaluate(() => window.releaseFirstRead());
    await reader.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await drawer.getByRole("button").filter({ hasText: old.question }).count(), 0);
    await button(drawer, "닫기").click();
    await askModel(reader, live, followup);
    drawer = await list(reader);
    await drawer.getByRole("button").filter({ hasText: followup.question }).waitFor();
    assert.equal(await drawer.locator(".saved-chat-list button").count(), 2);
    assert.equal(await drawer.getByRole("button").filter({ hasText: old.question }).count(), 0);
    await reloadHome(reader);
    await assertCurrent(context, live);
    await assertSavedExchanges(reader, [[live, followup], [replacement, fresh]]);
  } finally { await reader.evaluate(() => window.releaseFirstRead?.()).catch(() => {}); }
}));

test("a failed reservation that cannot be restored does not report a completed deletion", { timeout: 45000 }, () => withContext(async context => {
  const page = await context.newPage();
  const deletes = trackSessionDeletes(context);
  await open(page);
  const original = await startWithBinding(page);
  await askModel(page, original, modelTurns[0]);
  const drawer = await list(page);
  await button(drawer, "모든 대화 기록 삭제").click();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, key) {
      if (this.name === "meta" && key === "delete-reservations") {
        IDBObjectStore.prototype.put = put;
        throw new DOMException("Storage full", "QuotaExceededError");
      }
      return put.call(this, value, key);
    };
  });
  await button(drawer, "모두 삭제하기").click();
  await drawer.getByText(/삭제를 완료하지 못했어요/).waitFor();
  await page.addInitScript(() => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      const request = get.call(this, key);
      const tx = this.transaction;
      if (this.name === "meta" && key === "delete-reservations" && tx.mode === "readonly") tx.abort();
      return request;
    };
    window.restoreReservationReads = () => { IDBObjectStore.prototype.get = get; };
  });
  await reloadHome(page);
  const finish = button(page, "삭제 마무리");
  await finish.waitFor();
  await page.evaluate(() => window.restoreReservationReads());
  await finish.click();
  await finish.waitFor({ state: "detached" });
  await assertSavedExchanges(page, [[original, modelTurns[0]]]);
  assert.deepEqual(deletes, []);
  assert.equal(await page.getByText("대화 기록 삭제를 마쳤어요.", { exact: true }).count(), 0, "an uncommitted deletion cannot be reported complete");
  await page.getByText("저장된 삭제 요청을 찾지 못했어요. 이전 대화에서 기록을 확인해 주세요.", { exact: true }).waitFor();
}));

test("a question saved after the delete click still reaches the model when its save completes late", { timeout: 45000 }, () => withContext(async context => {
  const owner = await context.newPage(), survivor = await context.newPage();
  const [before, crossing, followup] = modelTurns;
  await open(owner);
  const target = await startWithBinding(owner);
  await ask(owner);
  const drawer = await list(owner);
  await button(drawer, "모든 대화 기록 삭제").click();
  const resume = Promise.withResolvers();
  await owner.route("**/api/sessions/browser", async route => {
    await resume.promise;
    await route.continue().catch(() => {});
  });
  try {
    await open(survivor);
    const live = await startWithBinding(survivor);
    await askModel(survivor, live, before);
    await stallConfirmedDeletion(owner, survivor, target.sessionId);
    await holdArchiveListResult(survivor);
    const beforeCalls = modelPrompts.length;
    await submitQuestion(survivor, crossing.question);
    await survivor.waitForFunction(() => !!window.releaseArchiveListResult);
    await finishPredecessorClear(owner, target, () => owner.evaluate(() => window.releaseArchiveDelete()));
    await chat(survivor).getByText(before.question, { exact: true }).waitFor({ state: "detached" });

    const response = survivor.waitForResponse(turnResponse, { timeout: 5000 });
    await survivor.evaluate(() => window.releaseArchiveListResult());
    await verifyModelReply(survivor, await response, live, crossing, beforeCalls);
    await askModel(survivor, live, followup);
    await reloadHome(survivor);
    await assertCurrent(context, live);
    await assertArchivedTurns(survivor, [crossing, followup]);
  } finally {
    resume.resolve();
    await survivor.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
    await owner.evaluate(() => window.releaseArchiveDelete?.()).catch(() => {});
  }
}));

for (const [afterDelete, receivedNotice] of [[true, true], [false, true], [true, false], [false, false]]) {
  test(`a delayed question saved ${afterDelete ? "after" : "before"} the delete click follows clear metadata ${receivedNotice ? "after notification" : "without notification"}`, { timeout: 45000 }, () => withContext(async context => {
    const owner = await context.newPage(), survivor = await context.newPage();
    const [before, crossing, followup] = modelTurns;
    const sent = [];
    context.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith("/api/turns")) sent.push(req.postDataJSON().text);
    });
    if (!receivedNotice) await controlArchiveNotifications(survivor);
    await open(owner);
    const target = await startWithBinding(owner);
    await ask(owner);
    const drawer = await list(owner);
    await button(drawer, "모든 대화 기록 삭제").click();
    const resume = Promise.withResolvers();
    await owner.route("**/api/sessions/browser", async route => { await resume.promise; await route.continue().catch(() => {}); });
    try {
      await open(survivor);
      const live = await startWithBinding(survivor);
      await askModel(survivor, live, before);
      if (afterDelete) await stallConfirmedDeletion(owner, survivor, target.sessionId);
      await holdArchiveListResult(survivor);
      const callsBefore = modelPrompts.length;
      await submitQuestion(survivor, crossing.question);
      await survivor.waitForFunction(() => !!window.releaseArchiveListResult);
      if (!afterDelete) await stallConfirmedDeletion(owner, survivor, target.sessionId);
      await failArchiveListReads(survivor);
      if (!receivedNotice) await survivor.evaluate(() => { window.holdClearNotice = true; });
      else await survivor.evaluate(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
          const req = get.call(this, key), tx = this.transaction;
          if (this.name === "meta" && key === "archive" && tx.mode === "readonly") {
            tx.addEventListener("complete", () => {
              if (req.result?.revision > 0 && !req.result?.pendingDeletions?.length) {
                requestAnimationFrame(() => requestAnimationFrame(() => { window.observedCleanupWithoutRows = true; }));
              }
            });
          }
          return req;
        };
      });
      await finishPredecessorClear(owner, target, () => owner.evaluate(() => window.releaseArchiveDelete()));
      if (receivedNotice) await survivor.waitForFunction(() => window.observedCleanupWithoutRows && window.failedListReads > 0);
      else await survivor.waitForFunction(() => window.sawWithheldClear);
      await survivor.evaluate(() => window.restoreListReads());
      if (afterDelete) {
        const reply = survivor.waitForResponse(turnResponse, { timeout: 4000 }).catch(() => null);
        await survivor.evaluate(() => window.releaseArchiveListResult());
        const response = await reply;
        assert.ok(response, "durably saved question must reach the model");
        await verifyModelReply(survivor, response, live, crossing, callsBefore);
      } else {
        await survivor.evaluate(() => window.releaseArchiveListResult());
        await survivor.locator("textarea#question:enabled").waitFor();
      }
      assert.equal(await survivor.getByText("질문을 저장하지 못했어요. 저장 공간을 확인하고 다시 시도해 주세요.", { exact: true }).count(), 0);
      await askModel(survivor, live, followup);
      assert.equal(sent.filter(text => text === crossing.question).length, afterDelete ? 1 : 0);
      await reloadHome(survivor);
      await assertArchivedTurns(survivor, afterDelete ? [crossing, followup] : [followup]);
    } finally {
      resume.resolve();
      await survivor.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
      await owner.evaluate(() => window.releaseArchiveDelete?.()).catch(() => {});
    }
  }));
}

for (const [action, description] of [
  ["retry", "discard a stale retry without a clear notice"],
  ["cancel", "cancel its hidden answer after a clear"],
  ["failure", "recover from a late failed answer without reviving its cleared question"],
  ["save", "finish saving a received answer without offering cancellation"],
]) {
  test(`a successor can ${description} and continue in the same session`, { timeout: 45000 }, () => withContext(async context => {
    const owner = await context.newPage(), survivor = await context.newPage();
    const [before, crossing, followup] = modelTurns;
    const retry = action === "retry";
    const sent = [];
    survivor.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith("/api/turns")) sent.push(req.postDataJSON().text);
    });
    if (retry) await controlArchiveNotifications(survivor);
    await open(owner);
    const target = await startWithBinding(owner);
    await ask(owner);
    const drawer = await list(owner);
    await button(drawer, "모든 대화 기록 삭제").click();
    const resume = Promise.withResolvers(), releaseAnswer = Promise.withResolvers(), heldAnswer = Promise.withResolvers();
    await owner.route("**/api/sessions/browser", async route => { await resume.promise; await route.continue().catch(() => {}); });
    try {
      await open(survivor);
      const live = await startWithBinding(survivor);
      await askModel(survivor, live, before);
      const beforeCalls = modelPrompts.length;
      await survivor.route("**/api/turns", async route => {
        if (retry) return route.abort("connectionreset");
        const response = await route.fetch();
        heldAnswer.resolve(response.status());
        await releaseAnswer.promise;
        if (action === "failure") return route.abort("connectionreset").catch(() => {});
        await route.fulfill({ response }).catch(() => {});
      }, { times: 1 });
      await submitQuestion(survivor, crossing.question);
      if (retry) {
        await button(chat(survivor), "다시 시도").waitFor();
        await survivor.evaluate(() => { window.holdClearNotice = true; });
      } else {
        assert.equal(await withinPhase(heldAnswer.promise, "holding the model answer"), 200);
        const cancel = button(chat(survivor), "답변 취소");
        await cancel.waitFor();
        if (action === "cancel") await cancel.focus();
      }
      await stallConfirmedDeletion(owner, survivor, target.sessionId);
      await finishPredecessorClear(owner, target, () => owner.evaluate(() => window.releaseArchiveDelete()));
      if (retry) {
        await survivor.waitForFunction(() => window.sawWithheldClear);
        await button(chat(survivor), "다시 시도").click();
      } else if (action === "cancel") {
        await chat(survivor).getByText(crossing.question, { exact: true }).waitFor({ state: "detached" });
        assert.ok(await survivor.locator("textarea#question").isDisabled());
        const cancel = button(chat(survivor), "답변 취소");
        assert.ok(await cancel.isVisible(), "a cleared question must not take away the in-flight cancellation control");
        assert.ok(await cancel.evaluate(node => node === document.activeElement), "focus should follow the surviving cancel action");
        await survivor.keyboard.press("Enter");
      } else if (action === "failure") {
        await chat(survivor).getByText(crossing.question, { exact: true }).waitFor({ state: "detached" });
        releaseAnswer.resolve();
      } else {
        await chat(survivor).getByText(crossing.question, { exact: true }).waitFor({ state: "detached" });
        await holdArchiveListResult(survivor);
        const response = survivor.waitForResponse(turnResponse);
        releaseAnswer.resolve();
        await survivor.waitForFunction(() => !!window.releaseArchiveListResult);
        const rows = await survivor.evaluate(readArchiveRows);
        assert.equal(rows[0]?.turns[0]?.answer?.text, crossing.answer);
        assert.ok(await survivor.locator("textarea#question").isDisabled());
        assert.equal(await button(chat(survivor), "답변 취소").count(), 0, "a received answer can no longer be cancelled while being saved");
        await survivor.evaluate(() => window.releaseArchiveListResult());
        await verifyModelReply(survivor, await response, live, crossing, beforeCalls);
      }
      await survivor.locator("textarea#question:enabled").waitFor();
      await askModel(survivor, live, followup);
      releaseAnswer.resolve();
      assert.equal(sent.filter(text => text === crossing.question).length, 1);
      await reloadHome(survivor);
      await assertCurrent(context, live);
      await assertArchivedTurns(survivor, action === "save" ? [crossing, followup] : [followup]);
    } finally {
      resume.resolve();
      releaseAnswer.resolve();
      await survivor.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
      await owner.evaluate(() => window.releaseArchiveDelete?.()).catch(() => {});
    }
  }));
}

for (const [clear, failCheck, description] of [
  [true, false, "a missed clear cannot show a deleted answer after delayed save delivery"],
  [false, true, "a fresh read publishes a saved answer after its deletion check failed"],
  [true, true, "a fresh read keeps a deleted answer hidden after its deletion check failed"],
]) {
  test(description, { timeout: 45000 }, () => withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const [old, crossing, followup] = modelTurns;
    const releaseStatus = Promise.withResolvers();
    await controlArchiveNotifications(b);
    await open(a);
    const target = await startWithBinding(a);
    if (clear) {
      await ask(a);
      await button(await list(a), "모든 대화 기록 삭제").click();
    }
    await a.route("**/api/sessions/browser", async route => { await releaseStatus.promise; await route.continue().catch(() => {}); });
    try {
      await open(b);
      const live = await startWithBinding(b);
      await askModel(b, live, old);
      await b.evaluate(() => { window.holdClearNotice = true; });
      await b.route("**/api/turns", async route => {
        const response = await route.fetch();
        await holdArchiveListResult(b);
        await route.fulfill({ response });
      }, { times: 1 });
      const answerResponse = b.waitForResponse(turnResponse);
      await submitQuestion(b, crossing.question);
      const response = await answerResponse;
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).answer.text, crossing.answer);
      await b.waitForFunction(() => !!window.releaseArchiveListResult);
      const newAnswer = chat(b).getByText(crossing.answer, { exact: true });
      assert.equal(await newAnswer.count(), 0, "the approved answer has not yet appeared in tab B");
      const rowsBefore = await b.evaluate(readArchiveRows);
      assert.ok(rowsBefore.some(record => record.turns.some(turn => turn.answer?.text === crossing.answer)), "the answer transaction committed before A clicked delete");
      if (clear) {
        await stallConfirmedDeletion(a, b, target.sessionId);
        await finishPredecessorClear(a, target, () => a.evaluate(() => window.releaseArchiveDelete()));
        await b.waitForFunction(() => window.sawWithheldClear);
        assert.deepEqual(await b.evaluate(readArchiveRows), [], "A removed the answer from the shared database");
      }
      if (failCheck) await b.evaluate(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key, ...args) {
          const request = get.call(this, key, ...args);
          if (this.name === "meta" && key === "clear-cutoff" && this.transaction.mode === "readonly") {
            IDBObjectStore.prototype.get = get;
            this.transaction.abort();
          }
          return request;
        };
      });

      await b.evaluate(() => window.releaseArchiveListResult());
      await b.locator("textarea#question:enabled").waitFor();
      const visibleBeforeRefresh = await newAnswer.isVisible();
      if (clear) assert.deepEqual(await b.evaluate(readArchiveRows), []);
      if (failCheck) {
        const unavailable = b.getByRole("status").filter({ hasText: "최신 기록을 확인하지 못했어요" });
        await unavailable.waitFor();
        assert.equal(visibleBeforeRefresh, false, "an unverified answer should stay hidden until the read succeeds");
        await b.evaluate(() => {
          window.holdClearNotice = false;
          window.dispatchEvent(new Event("focus"));
        });
        await unavailable.waitFor({ state: "detached" });
        await newAnswer.waitFor({ state: clear ? "detached" : "visible" });
      }
      await askModel(b, live, followup);
      await reloadHome(b);
      await assertCurrent(context, live);
      await assertArchivedTurns(b, clear ? [followup] : [old, crossing, followup]);
      if (clear) assert.equal(visibleBeforeRefresh, false, "B displayed a previously unseen deleted answer after receiving the late callback");
    } finally {
      releaseStatus.resolve();
      await b.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
      await a.evaluate(() => window.releaseArchiveDelete?.()).catch(() => {});
    }
  }));
}

test("an open tab can read a populated older replacement under quota", { timeout: 45000 }, () => withContext(async context => {
  const reader = await context.newPage(), older = await context.newPage();
  await open(reader);
  await askModel(reader, await startWithBinding(reader), modelTurns[0]);
  let drawer = await list(reader);
  await drawer.getByRole("button").filter({ hasText: modelTurns[0].question }).waitFor();
  const [row] = await reader.evaluate(readArchiveRows);
  // Keep the old snapshot in this tab, but leave the active session so its expiry prompt cannot cover the test.
  await button(drawer, "닫기").click();
  await goHome(reader);
  drawer = await list(reader);
  await drawer.getByRole("button").filter({ hasText: modelTurns[0].question }).waitFor();
  await open(older);
  await failArchiveListReads(older);
  await reader.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, key) {
      if(this.name === "meta" && key === "operation-order") throw new DOMException("Storage full", "QuotaExceededError");
      return put.call(this, value, key);
    };
    window.restoreOrderWrites = () => { IDBObjectStore.prototype.put = put; };
  });
  const [question, answer] = [modelTurns[1].question, modelTurns[1].answer];
  await replaceBrowserArchive(older, [{ ...row, title: question, turns: [
    { ...row.turns[0], question, answer: { ...row.turns[0].answer, text: answer } },
  ] }]);
  await reader.evaluate(() => window.dispatchEvent(new Event("focus")));
  const retry = button(drawer, "목록 다시 불러오기");
  const item = drawer.getByRole("button").filter({hasText: question});
  await retry.or(item).waitFor();
  if (await retry.isVisible()) await retry.click();
  await retry.or(item).waitFor();
  const shownDuringQuota = await item.isVisible();
  await reader.evaluate(() => window.restoreOrderWrites());
  if (!shownDuringQuota) await retry.click();
  await item.waitFor();
  await item.click();
  await drawer.getByText(answer, { exact: true }).waitFor();
  assert.equal(await drawer.getByRole("article").count(), 1);
  assert.ok(shownDuringQuota, "valid archived answer should remain readable when writes to the order counter fail");
}));

for (const sharedClick of [false, true]) {
  test(sharedClick
      ? "the same recorded delete click is recognized after the other tab completes it"
      : "a missing delete request is reported even if older cleanup succeeds", { timeout: 45000 }, () => withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const deletes = trackSessionDeletes(context);
    await open(a);
    const original = await startWithBinding(a);
    await askModel(a, original, modelTurns[0]);
    const first = await list(a);
    await button(first, "모든 대화 기록 삭제").click();
    const observe = Promise.withResolvers();
    await a.route("**/api/sessions/browser", async route => { await observe.promise; await route.continue().catch(() => {}); });
    try {
      if (sharedClick) await controlArchiveNotifications(b);
      await open(b);
      const live = await startWithBinding(b);
      await a.route("**/api/sessions/current", route => route.abort("failed"), { times: 1 });
      await button(first, "모두 삭제하기").click();
      await a.getByText(/기록을 삭제했어요\. 남은 정리는/).waitFor();
      await askModel(b, live, modelTurns[1]);
      const drawer = await list(b);
      await button(drawer, "모든 대화 기록 삭제").click();
      let reservation;
      if (sharedClick) {
        reservation = await abortConfirmedClear(b, drawer);
      } else {
        await b.evaluate(() => {
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (value, key) {
            if (this.name === "meta" && key === "delete-reservations") {
              IDBObjectStore.prototype.put = put;
              throw new DOMException("Storage full", "QuotaExceededError");
            }
            return put.call(this, value, key);
          };
        });
        await button(drawer, "모두 삭제하기").click();
        await drawer.getByText(/삭제를 완료하지 못했어요/).waitFor();
      }
      await b.addInitScript(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
          const req = get.call(this, key);
          if (this.name === "meta" && key === "delete-reservations" && this.transaction.mode === "readonly") {
            window.failedReservationRead = true;
            this.transaction.abort();
          }
          return req;
        };
        window.restoreReservationReads = () => { IDBObjectStore.prototype.get = get; };
      });
      await reloadHome(b);
      const finish = button(b, "삭제 마무리");
      await b.waitForFunction(() => window.failedReservationRead);
      await finish.waitFor();
      if (sharedClick) {
        await b.evaluate(() => { window.holdClearNotice = true; });
        // A duplicated tab can inherit the original tab's session-storage pointer.
        observe.resolve();
        await a.unroute("**/api/sessions/browser");
        await a.evaluate(id => sessionStorage.setItem("sejong-preview:/sejong-review:unfinished-archive-delete", id), reservation.id);
        await reloadHome(a);
        const duplicateRetry = button(a, "삭제 마무리");
        await duplicateRetry.waitFor();
        await duplicateRetry.click();
        await a.getByText("대화 기록 삭제를 마쳤어요.", { exact: true }).waitFor();
        await b.waitForFunction(() => window.sawWithheldClear);
      }
      await b.evaluate(() => window.restoreReservationReads());
      await finish.click();
      await finish.waitFor({ state: "detached" });
      if (sharedClick) {
        const done = b.getByText("대화 기록 삭제를 마쳤어요.", { exact: true });
        const missing = b.getByText(/저장된 삭제 요청을 찾지 못했어요/);
        await done.or(missing).waitFor();
        assert.ok(await done.isVisible());
        assert.deepEqual(await b.evaluate(readArchiveRows), []);
        assert.deepEqual(deletes, [original, live]);
      } else {
        await b.getByText(/저장된 삭제 요청을 찾지 못했어요/).waitFor();
        assert.equal(await b.getByText("대화 기록 삭제를 마쳤어요.", { exact: true }).count(), 0);
        assert.deepEqual(deletes, [original]);
        await assertSavedExchanges(b, [[live, modelTurns[1]]]);
      }
    } finally { observe.resolve(); }
  }));
}

async function holdMetaResult(page, { nth = 1, abort = false } = {}) {
  await page.evaluate(({ nth, abort }) => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key, ...args) {
      const request = get.call(this, key, ...args);
      const tx = this.transaction;
      if (this.name !== "meta" || key !== "clear-cutoff" || tx.mode !== "readonly" ||
          !tx.db.name.endsWith(":sejong-chat-archive-v2") || --nth !== 0) return request;
      IDBObjectStore.prototype.get = get;
      request.addEventListener("success", () => {
        const completion = abort ? "onabort" : "oncomplete";
        const callback = tx[completion];
        tx[completion] = event => {
          window.releaseHeldMeta = () => {
            window.releaseHeldMeta = undefined;
            callback.call(tx, event);
          };
        };
        if (abort) tx.abort();
      });
      return request;
    };
  }, { nth, abort });
}


async function watchForDeletedAnswer(page, answer) {
  await page.evaluate(answer => {
    const dialogue = document.querySelector(".dialogue");
    window.deletedAnswerAppeared = dialogue.textContent.includes(answer);
    const observer = new MutationObserver(records => {
      if (dialogue.textContent.includes(answer) || records.some(record =>
        record.oldValue?.includes(answer) ||
        [...record.addedNodes, ...record.removedNodes].some(node => node.textContent?.includes(answer))
      )) window.deletedAnswerAppeared = true;
    });
    observer.observe(dialogue, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
  }, answer);
}
for (const clear of [false, true]) {
  test(`an approved answer follows delayed deletion-state delivery ${clear ? "after a missed completed clear" : "without a clear"}`, { timeout: 45000 }, () => withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const [old, crossing, followup] = modelTurns;
    const releaseStatus = Promise.withResolvers();
    await controlArchiveNotifications(b);
    await open(a);
    const target = await startWithBinding(a);
    if (clear) {
      await ask(a);
      await button(await list(a), "모든 대화 기록 삭제").click();
    }
    await a.route("**/api/sessions/browser", async route => { await releaseStatus.promise; await route.continue().catch(() => {}); });
    try {
      await open(b);
      const live = await startWithBinding(b);
      await askModel(b, live, old);
      await b.evaluate(() => { window.holdClearNotice = true; });
      await b.route("**/api/turns", async route => {
        const response = await route.fetch();
        await holdArchiveListResult(b);
        await route.fulfill({ response });
      }, { times: 1 });
      const approved = b.waitForResponse(turnResponse);
      await submitQuestion(b, crossing.question);
      assert.equal((await (await approved).json()).answer.text, crossing.answer);
      await b.waitForFunction(() => !!window.releaseArchiveListResult);
      await holdMetaResult(b);
      await b.evaluate(() => window.releaseArchiveListResult());
      await b.waitForFunction(() => !!window.releaseHeldMeta);
      const answer = chat(b).getByText(crossing.answer, { exact: true });
      assert.equal(await answer.count(), 0);
      assert.ok((await b.evaluate(readArchiveRows)).some(row => row.turns.some(turn => turn.answer?.text === crossing.answer)));
      if (clear) {
        await stallConfirmedDeletion(a, b, target.sessionId);
        await finishPredecessorClear(a, target, () => a.evaluate(() => window.releaseArchiveDelete()));
        await b.waitForFunction(() => window.sawWithheldClear);
        assert.deepEqual(await b.evaluate(readArchiveRows), []);
      }
      if (clear) await watchForDeletedAnswer(b, crossing.answer);
      await b.evaluate(() => window.releaseHeldMeta());
      await b.locator("textarea#question:enabled").waitFor();
      if (!clear) await answer.waitFor();
      else assert.equal(await answer.isVisible(), false);
      if (clear) assert.deepEqual(await b.evaluate(readArchiveRows), []);
      await askModel(b, live, followup);
      if (clear) assert.equal(await b.evaluate(() => window.deletedAnswerAppeared), false);
      await reloadHome(b);
      await assertCurrent(context, live);
      await assertArchivedTurns(b, clear ? [followup] : [old, crossing, followup]);
    } finally {
      releaseStatus.resolve();
      await b.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
      await b.evaluate(() => window.releaseHeldMeta?.()).catch(() => {});
      await a.evaluate(() => window.releaseArchiveDelete?.()).catch(() => {});
    }
  }));
}

test("a verified archive opened during the answer checkpoint restores the live answer", { timeout: 45000 }, () => withContext(async context => {
  const b = await context.newPage();
  const [old, crossing, followup] = modelTurns;
  // Exercise recovery by the specified event; this tab can otherwise consume its own
  // BroadcastChannel save notification and recover before the event under test.
  await controlArchiveNotifications(b);
  await open(b);
  const live = await startWithBinding(b);
  await askModel(b, live, old);
  await b.route("**/api/turns", async route => {
    const response = await route.fetch();
    await holdArchiveListResult(b);
    await route.fulfill({ response });
  }, { times: 1 });
  const approved = b.waitForResponse(turnResponse);
  await submitQuestion(b, crossing.question);
  assert.equal((await (await approved).json()).answer.text, crossing.answer);
  await b.waitForFunction(() => !!window.releaseArchiveListResult);
  await b.evaluate(() => {
    window.releaseAnswerCheckpoint = window.releaseArchiveListResult;
    window.releaseArchiveListResult = undefined;
  });
  try {
    // Begin a fresh archive read after the answer has committed but before its own verification completes.
    await holdArchiveListResult(b);
    const archive = await list(b);
    await b.waitForFunction(() => !!window.releaseArchiveListResult);
    await b.evaluate(() => {
      window.releaseOpenArchiveRead = window.releaseArchiveListResult;
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key, ...args) {
        const request = get.call(this, key, ...args);
        if (this.name === "meta" && key === "clear-cutoff" && this.transaction.mode === "readonly") {
          IDBObjectStore.prototype.get = get;
          this.transaction.abort();
        }
        return request;
      };
      window.releaseAnswerCheckpoint();
    });
    const unavailable = b.locator(".service-notice").filter({ hasText: "최신 기록을 확인하지 못했어요" });
    await unavailable.waitFor();
    await b.evaluate(() => window.releaseOpenArchiveRead());
    await archive.locator(".saved-chat-list button").getByText(old.question, { exact: true }).click();
    await archive.getByText(crossing.answer, { exact: true }).waitFor();
    await button(archive, "닫기").click();
    await chat(b).getByText(crossing.answer, { exact: true }).waitFor();
    await unavailable.waitFor({ state: "hidden" });
    await askModel(b, live, followup);
    await reloadHome(b);
    await assertCurrent(context, live);
    await assertArchivedTurns(b, [old, crossing, followup]);
  } finally {
    await b.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
    await b.evaluate(() => window.releaseAnswerCheckpoint?.()).catch(() => {});
    await b.evaluate(() => window.releaseOpenArchiveRead?.()).catch(() => {});
  }
}));

test("a saved voice reply clears the temporary archive verification warning", { timeout: 60000 }, () => withSampleContext(async (context, sampleAddress) => {
  const page = await context.newPage();
  // Exercise recovery by the specified event; this tab can otherwise consume its own
  // BroadcastChannel save notification and recover before the event under test.
  await controlArchiveNotifications(page);
  const question = "음성 보관 확인을 위한 질문입니다";
  const answer = "백성이 쉽게 글을 익혀 자기 뜻을 펼 수 있도록 만들었단다.";
  await open(page, sampleAddress + "&sample=1");
  await start(page);
  await button(page, "말로 질문").click();
  await button(page, "대화 시작").click();
  await page.locator(".voice-mode-panel [role=status]").getByText("듣는 중", { exact: true }).waitFor();
  await page.getByRole("textbox", { name: "모의 음성 질문 내용" }).fill(question);
  await page.evaluate(question => {
    // Separate the two synthetic voice events. Arm the fault at the user line's
    // committed write so a focus-triggered list read cannot consume it first.
    const timer = window.setTimeout;
    window.setTimeout = function (fn, delay, ...args) {
      if (delay !== 1200) return timer.call(this, fn, delay, ...args);
      window.setTimeout = timer;
      window.deliverMockVoiceAnswer = () => fn(...args);
      return 0;
    };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...args) {
      const request = put.call(this, value, ...args);
      if (this.name !== "chats" || !value.turns?.some(turn => turn.question === question)) return request;
      IDBObjectStore.prototype.put = put;
      const tx = this.transaction;
      request.addEventListener("success", () => {
        const complete = tx.oncomplete;
        tx.oncomplete = function (event) {
          const get = IDBObjectStore.prototype.get;
          IDBObjectStore.prototype.get = function (key, ...args) {
            const req = get.call(this, key, ...args);
            if (this.name === "meta" && key === "clear-cutoff" && this.transaction.mode === "readonly") {
              IDBObjectStore.prototype.get = get;
              this.transaction.abort();
              window.failedVoiceVerification = true;
            }
            return req;
          };
          complete.call(this, event);
        };
      });
      return request;
    };
  }, question);
  await button(page, "음성 이벤트 보내기").click();
  await page.waitForFunction(() => window.failedVoiceVerification && !!window.deliverMockVoiceAnswer);
  const unavailable = page.locator(".service-notice").filter({ hasText: "최신 기록을 확인하지 못했어요" });
  await unavailable.waitFor();
  await page.evaluate(() => window.deliverMockVoiceAnswer());
  await page.locator(".dialogue").getByText(answer, { exact: true }).waitFor();
  await page.locator(".dialogue").getByText(question, { exact: true }).waitFor();
  assert.deepEqual((await page.evaluate(readArchiveRows)).map(row => row.turns.map(turn => [turn.question, turn.answer?.text])), [[[question, answer]]]);
  await unavailable.waitFor({ state: "hidden" });
  await reloadHome(page);
  await assertArchivedTurns(page, [{ question, answer }]);
}));
for (const destination of ["home", "reset"]) {
  test(`a late archive warning cannot carry over to ${destination}`, { timeout: 45000 }, () => withContext(async context => {
    const page = await context.newPage();
    const [old, crossing, followup] = modelTurns;
    const releasePrepare = Promise.withResolvers(), prepareHeld = Promise.withResolvers();
    try {
      await open(page);
      const before = await startWithBinding(page);
      await askModel(page, before, old);
      await page.route("**/api/turns", async route => {
        const response = await route.fetch();
        await holdMetaResult(page, { abort: true });
        await route.fulfill({ response });
      }, { times: 1 });
      const approved = page.waitForResponse(turnResponse);
      await submitQuestion(page, crossing.question);
      assert.equal((await (await approved).json()).answer.text, crossing.answer);
      await page.waitForFunction(() => !!window.releaseHeldMeta);
      assert.ok((await page.evaluate(readArchiveRows)).some(row => row.turns.some(turn => turn.answer?.text === crossing.answer)));
      const warning = /문답을 보관했지만 최신 기록을 확인하지 못했어요/;
      if (destination === "home") {
        await button(page, "세종톡 소개 화면").click();
        await holdArchiveListResult(page);
        await button(page, "보관하고 돌아가기").click();
        await page.waitForFunction(() => !!window.releaseArchiveListResult);
      } else {
        await page.route("**/api/sessions/prepare", async route => {
          const response = await route.fetch();
          prepareHeld.resolve(response.status());
          await releasePrepare.promise;
          await route.fulfill({ response }).catch(() => {});
        }, { times: 1 });
        await button(page, "새 대화").click();
        await button(page, "새로 시작하기").click();
        assert.ok([200, 201].includes(await withinPhase(prepareHeld.promise, "reset reaches session prepare")));
      }
      await page.evaluate(() => window.releaseHeldMeta());
      let next;
      if (destination === "home") {
        await page.evaluate(() => window.releaseArchiveListResult());
        await waitForHome(page);
      } else {
        const start = page.waitForResponse(isStart);
        releasePrepare.resolve();
        const response = await start;
        assert.equal(response.status(), 201);
        const data = await response.json();
        next = { generation: data.generation, sessionId: data.sessionId };
        await page.locator("textarea#question:enabled").waitFor();
      }
      const notice = page.locator("main").getByText(warning);
      assert.equal(await notice.isVisible(), false, "the warning belongs to the previous conversation");
      const oldRows = await page.evaluate(readArchiveRows);
      assert.deepEqual(oldRows.map(row => row.turns.map(turn => [turn.question, turn.answer?.text])),
        [[[old.question, old.answer], [crossing.question, crossing.answer]]]);
      if (next) {
        assert.notEqual(next.sessionId, before.sessionId);
        await askModel(page, next, followup);
        await reloadHome(page);
        await assertCurrent(context, next);
      }
    } finally {
      releasePrepare.resolve();
      await page.evaluate(() => window.releaseHeldMeta?.()).catch(() => {});
      await page.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
    }
  }));
}

test("cancellation while verification is delayed prevents dispatch but allows a new question", { timeout: 45000 }, () => withContext(async context => {
  const page = await context.newPage();
  const [old, cancelled, followup] = modelTurns;
  const sent = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url().endsWith("/api/turns")) sent.push(req.postDataJSON().text);
  });
  try {
    await open(page);
    const live = await startWithBinding(page);
    await askModel(page, live, old);
    await holdMetaResult(page, { nth: 2 });
    await submitQuestion(page, cancelled.question);
    await page.waitForFunction(() => !!window.releaseHeldMeta);
    const cancel = button(chat(page), "답변 취소");
    await cancel.click();
    await askModel(page, live, followup);
    await page.evaluate(() => window.releaseHeldMeta());
    assert.deepEqual(sent, [old.question, followup.question]);
    await reloadHome(page);
    await assertCurrent(context, live);
    const [row] = await page.evaluate(readArchiveRows);
    assert.deepEqual(row.turns.map(turn => [turn.question, turn.status]), [[old.question, "answered"], [cancelled.question, "cancelled"], [followup.question, "answered"]]);
  } finally {
    await page.evaluate(() => window.releaseHeldMeta?.()).catch(() => {});
  }
}));

test("a completed server clear does not indefinitely block the deleting tab", { timeout: 45000 }, () => withContext(async context => {
  const page = await context.newPage(), other = await context.newPage();
  const responseHeld = Promise.withResolvers(), release = Promise.withResolvers();
  const turn = modelTurns[0];
  try {
    await open(page);
    const session = await startWithBinding(page);
    await askModel(page, session, turn);
    await open(other);
    const drawer = await list(page);
    await button(drawer, "모든 대화 기록 삭제").click();
    await page.route("**/api/sessions/current", async route => {
      const response = await route.fetch();
      responseHeld.resolve(response.status());
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    }, { times: 1 });
    await button(drawer, "모두 삭제하기").click();
    const status = await withinPhase(responseHeld.promise, "real delete response withheld");
    assert.equal(status, 200);
    assert.equal((await (await api(context, "/api/sessions/browser")).json()).session, null);
    assert.deepEqual(await page.evaluate(readArchiveRows), []);
    const startAgain = button(page, "세종대왕 만나기");
    const retry = button(page, "삭제 마무리");
    await startAgain.waitFor();
    const archive = await list(other);
    await archive.getByText("보관된 대화가 없어요").waitFor();
    // Keep the original response withheld while the user actually recovers.
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some(node =>
      ["세종대왕 만나기", "삭제 마무리"].includes(node.textContent.trim()) && !node.disabled),
      undefined, { timeout: 6000 });
    if (await retry.isVisible() && await retry.isEnabled()) {
      await retry.click();
      await retry.waitFor({ state: "hidden" });
    }
    const next = await startWithBinding(page);
    assert.notEqual(next.sessionId, session.sessionId);
    release.resolve();
    await askModel(page, next, modelTurns[1]);
    await reloadHome(page);
    await assertCurrent(context, next);
    await assertArchivedTurns(page, [modelTurns[1]]);
  } finally { release.resolve(); }
}));

for (const [scenario, title] of [
  ["model context", "a cleared exchange is absent from the next model prompt"],
  ["question order", "an unreadable question order restores the draft and one retry reaches the same session"],
  ["answer tools", "a surviving retried answer retains working sources, listening and model context"],
]) {
  test(title, { timeout: 45000 }, () => withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const [old, crossing, followup] = modelTurns;
    const releaseStatus = Promise.withResolvers();
    const sent = [];
    b.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith("/api/turns")) sent.push(req.postDataJSON().text);
    });
    await open(a);
    const target = await startWithBinding(a);
    await ask(a);
    await button(await list(a), "모든 대화 기록 삭제").click();
    await a.route("**/api/sessions/browser", async route => {
      await releaseStatus.promise;
      await route.continue().catch(() => {});
    });
    try {
      await open(b);
      const live = await startWithBinding(b);
      if (scenario === "answer tools") {
        await b.route("**/api/turns", route => route.abort("connectionreset"), { times: 1 });
        await submitQuestion(b, crossing.question);
        await button(chat(b), "다시 시도").waitFor();
      }
      await askModel(b, live, old);
      await stallConfirmedDeletion(a, b, target.sessionId);
      let survivingAnswerId;
      if (scenario === "answer tools") {
        const modelCall = modelPrompts.length;
        const response = b.waitForResponse(turnResponse);
        await button(chat(b), "다시 시도").click();
        const reply = await response;
        await verifyModelReply(b, reply, live, crossing, modelCall);
        survivingAnswerId = (await reply.json()).answer.answerId;
        assert.equal(await chat(b).getByText(old.answer, { exact: true }).count(), 1);
      }
      await finishPredecessorClear(a, target, () => a.evaluate(() => window.releaseArchiveDelete()));
      await chat(b).getByText(old.question, { exact: true }).waitFor({ state: "detached" });

      if (scenario === "question order") {
        await b.evaluate(() => {
          const get = IDBObjectStore.prototype.get;
          IDBObjectStore.prototype.get = function(key, ...args) {
            const req = get.call(this, key, ...args);
            const tx = this.transaction;
            if (this.name === "meta" && key === "operation-order" && tx.mode === "readonly" &&
                tx.objectStoreNames.length === 1 && tx.db.name.endsWith(":sejong-chat-archive-v2")) {
              IDBObjectStore.prototype.get = get;
              window.observedFailedQuestionOrder = true;
              req.addEventListener("success", () => tx.abort());
            }
            return req;
          };
        });
        await submitQuestion(b, crossing.question);
        await b.waitForFunction(() => window.observedFailedQuestionOrder);
        await b.locator("textarea#question:enabled").waitFor();
        assert.equal(await b.locator("textarea#question").inputValue(), crossing.question);
        assert.deepEqual(sent, [old.question], "an unverified question must not be sent");
        const calls = modelPrompts.length;
        const [reply] = await Promise.all([
          b.waitForResponse(turnResponse), button(b, "질문 보내기").click(),
        ]);
        await verifyModelReply(b, reply, live, crossing, calls);
        assert.deepEqual(sent, [old.question, crossing.question]);
      } else if (scenario === "answer tools") {
        const turn = chat(b).locator(".conversation-turn").filter({ hasText: crossing.answer });
        const sources = button(turn, "이 이야기의 출처 보기");
        await sources.click();
        await turn.locator("#answer-sources").waitFor();
        assert.equal(await sources.getAttribute("aria-expanded"), "true");
        await sources.click();
        await turn.locator("#answer-sources").waitFor({ state: "hidden" });
        // Verify the button selects this approved answer without depending on an external TTS provider.
        await b.route("**/api/speech", route => route.abort(), { times: 1 });
        const [speech] = await Promise.all([
          b.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/api/speech")),
          button(turn, "답변 듣기").click(),
        ]);
        assert.ok(survivingAnswerId);
        assert.equal(speech.postDataJSON().answerId, survivingAnswerId);
        assert.equal(speech.headers()["x-sejong-session-id"], live.sessionId);
      }
      const prompt = await askModel(b, live, followup);
      const history = prompt.match(/\[최근 승인 대화\]\n([\s\S]*?)\n\n\[사용자 질문\]/)?.[1];
      assert.equal(typeof history, "string", "the model must receive a recent-conversation section");
      assert.ok(!history.includes(old.question) && !history.includes(old.answer), "deleted exchange reached the model");
      if (scenario !== "model context") {
        assert.ok(history.includes(crossing.question) && history.includes(crossing.answer), "surviving exchange missing from model context");
      }
      if (scenario === "question order") assert.deepEqual(sent, [old.question, crossing.question, followup.question]);
      await reloadHome(b);
      await assertCurrent(context, live);
      await assertArchivedTurns(b, scenario === "model context" ? [followup] : [crossing, followup]);
    } finally {
      releaseStatus.resolve();
      await a.evaluate(() => window.releaseArchiveDelete?.()).catch(() => {});
    }
  }));
}

for (const invalidMessage of [false, true]) {
  test(`opening a legacy record with a ${invalidMessage ? "malformed" : "string"} error message`, { timeout: 45000 }, () => withContext(async context => {
    const page = await context.newPage();
    const title = "이전 버전에서 보관한 대화";
    const kept = "함께 보관한 정상 답변입니다.";
    const crashes = [];
    page.on("pageerror", error => crashes.push(error.message));
    await page.addInitScript(({ invalidMessage, title, kept }) => {
      if (sessionStorage.getItem("planted-archive")) return;
      sessionStorage.setItem("planted-archive", "1");
      localStorage.setItem("sejong-preview:/sejong-review:sejong-chat-history-v1", JSON.stringify([{
        id: "legacy-synthetic-record", title, sample: false, savedAt: "2026-12-01T10:00:00.000Z",
        turns: [
          { question: "정상 문답", answer: { kind: "conversation", text: kept, sources: [] }, status: "answered" },
          { question: "예전에 실패한 문답", answer: null, status: "failed", error: { message: invalidMessage ? { detail: "연결 끊김" } : "연결이 끊겼어요." } },
        ],
      }]));
    }, { invalidMessage, title, kept });
    await open(page);
    const drawer = await list(page);
    const row = drawer.getByRole("button").filter({ hasText: title });
    await row.waitFor();
    const archivedRows = await page.evaluate(readArchiveRows);
    assert.deepEqual(archivedRows.flatMap(row => row.turns.map(turn => turn.question)), ["정상 문답", "예전에 실패한 문답"]);
    await row.click();
    const answer = drawer.getByText(kept, { exact: true });
    await answer.waitFor();
    if (!invalidMessage) await drawer.getByText("연결이 끊겼어요.", { exact: true }).waitFor();
    assert.deepEqual(crashes, []);
  }));
}

test("a read abort after dispatch still settles the original model request", { timeout: 45_000 }, () => withContext(async context => {
  const page = await context.newPage();
  const [first, followup] = modelTurns;
  await open(page);
  const session = await startWithBinding(page);
  await page.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction;
    const send = window.fetch;
    let lastRead;
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = transaction.apply(this, args);
      if (this.name.endsWith(":sejong-chat-archive-v2") && tx.mode === "readonly" && tx.objectStoreNames.contains("meta")) lastRead = tx;
      return tx;
    };
    window.fetch = function (input, options) {
      const result = send.call(this, input, options);
      if (String(input).endsWith("/api/turns") && options?.method === "POST") {
        window.fetch = send;
        IDBDatabase.prototype.transaction = transaction;
        lastRead.abort();
        window.abortedAfterDispatch = true;
      }
      return result;
    };
  });
  await askModel(page, session, first);
  assert.equal(await page.evaluate(() => window.abortedAfterDispatch), true);
  await askModel(page, session, followup);
  await reloadHome(page);
  await assertCurrent(context, session);
  await assertArchivedTurns(page, [first, followup]);
}));

async function failNextTurnOrderRead(page, beforeResult = false) {
  await page.evaluate(beforeResult => {
    const get = IDBObjectStore.prototype.get;
    const seen = new WeakSet();
    IDBObjectStore.prototype.get = function(key, ...args) {
      const tx = this.transaction, request = get.call(this, key, ...args);
      // observeArchiveOrder reads just this key. Metadata refresh reads "archive" first.
      if (!seen.has(tx) && this.name === "meta" && key === "operation-order" && tx.mode === "readonly" &&
          tx.objectStoreNames.length === 1 && tx.db.name.endsWith(":sejong-chat-archive-v2")) {
        IDBObjectStore.prototype.get = get;
        const fail = () => {
          window.failedTurnOrderRead = true;
          tx.abort();
        };
        if (beforeResult) fail();
        else request.addEventListener("success", fail, { once: true });
      }
      seen.add(tx);
      return request;
    };
  }, beforeResult);
}

test("a fixed question keeps its draft after a successor's first post-clear order read fails", { timeout: 45000 }, () => withContext(async context => {
  const a = await context.newPage(), b = await context.newPage();
  const question = "백성을 위해 어떤 일을 했나요?";
  await open(a);
  const target = await startWithBinding(a);
  await ask(a);
  const drawer = await list(a);
  await button(drawer, "모든 대화 기록 삭제").click();
  const resume = Promise.withResolvers();
  await a.route("**/api/sessions/browser", async route => { await resume.promise; await route.continue().catch(() => {}); });
  try {
    await open(b);
    const live = await startWithBinding(b);
    await askModel(b, live, modelTurns[0]);
    await finishPredecessorClear(a, target, () => button(drawer, "모두 삭제하기").click());
    await chat(b).getByText(modelTurns[0].answer, { exact: true }).waitFor({ state: "detached" });

    const draft = b.locator("textarea#question");
    await draft.fill(question);
    await failNextTurnOrderRead(b);
    const send = button(b, "질문 보내기");
    await send.click();
    await b.getByText("질문을 보내지 못했어요. 입력한 내용은 남아 있으니 다시 보내 주세요.", { exact: true }).waitFor();
    assert.equal(await draft.inputValue(), question);
    assert.equal(await chat(b).locator(".conversation-turn").filter({ hasText: question }).count(), 0);
    assert.deepEqual(await b.evaluate(readArchiveRows), []);

    await send.click(); // Retry the retained draft without filling it again.
    const answer = chat(b).getByText(/^백성의 삶을 더 편안하게/);
    await answer.waitFor();
    const text = await answer.innerText();
    await reloadHome(b);
    await assertCurrent(context, live);
    await assertSavedExchanges(b, [[live, { question, answer: text }]]);
  } finally { resume.resolve(); }
}));

test("an open archive rereads a held pre-clear list after a missed notice without rendering the deleted exchange", { timeout: 45000 }, () => withContext(async context => {
  const a = await context.newPage(), b = await context.newPage();
  const [old, kept] = modelTurns;
  await controlArchiveNotifications(b);
  await open(a);
  const target = await startWithBinding(a);
  await ask(a);
  await button(await list(a), "모든 대화 기록 삭제").click();
  const resume = Promise.withResolvers();
  await a.route("**/api/sessions/browser", async route => { await resume.promise; await route.continue().catch(() => {}); });
  try {
    await open(b);
    const live = await startWithBinding(b);
    await askModel(b, live, old);
    await stallConfirmedDeletion(a, b, target.sessionId);
    await askModel(b, live, kept);
    await b.evaluate(() => { window.holdClearNotice = true; });
    await holdArchiveListResult(b);
    const drawer = await list(b);
    await b.waitForFunction(() => !!window.releaseArchiveListResult);
    await drawer.getByText("이전 대화를 불러오는 중이에요.", { exact: true }).waitFor();
    await finishPredecessorClear(a, target, () => a.evaluate(() => window.releaseArchiveDelete()));
    await b.waitForFunction(() => window.sawWithheldClear);

    // Observe the open drawer from stale delivery through opening the surviving detail.
    await drawer.evaluate((node, old) => {
      const stale = text => text?.includes(old.question) || text?.includes(old.answer);
      window.staleDrawerContent = !!stale(node.textContent);
      new MutationObserver(records => {
        if (stale(node.textContent) || records.some(r => stale(r.oldValue) ||
            [...r.addedNodes, ...r.removedNodes].some(child => stale(child.textContent)))) window.staleDrawerContent = true;
      }).observe(node, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
    }, old);
    await observeNextArchiveListRead(b);
    await b.evaluate(() => window.releaseArchiveListResult());
    await b.waitForFunction(() => window.archiveListRendered);
    const entries = drawer.locator(".saved-chat-list button");
    await entries.getByText(kept.question, { exact: true }).waitFor();
    assert.deepEqual(await entries.locator("strong").allTextContents(), [kept.question]);
    await entries.click();
    await drawer.getByText(kept.answer, { exact: true }).waitFor();
    assert.deepEqual(await drawer.locator(".history-message p").allTextContents(), [kept.question, kept.answer]);
    assert.equal(await b.evaluate(() => window.staleDrawerContent), false);
  } finally {
    resume.resolve();
    await b.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
    await a.evaluate(() => window.releaseArchiveDelete?.()).catch(() => {});
  }
}));

test("a clear between question storage and dispatch retains the surviving exchange in the model prompt", { timeout: 45_000 }, () => withContext(async context => {
  const a = await context.newPage(), b = await context.newPage();
  const [old, kept, followup] = modelTurns;
  const releaseStatus = Promise.withResolvers();
  await controlArchiveNotifications(b);
  await open(a);
  const target = await startWithBinding(a);
  await ask(a);
  await button(await list(a), "모든 대화 기록 삭제").click();
  await a.route("**/api/sessions/browser", async route => {
    await releaseStatus.promise;
    await route.continue().catch(() => {});
  });
  try {
    await open(b);
    const live = await startWithBinding(b);
    await askModel(b, live, old);
    await stallConfirmedDeletion(a, b, target.sessionId);
    await askModel(b, live, kept);
    await b.evaluate(() => { window.holdClearNotice = true; });
    await holdArchiveListResult(b);
    const modelCall = modelPrompts.length;
    await submitQuestion(b, followup.question);
    await b.waitForFunction(() => !!window.releaseArchiveListResult);
    await finishPredecessorClear(a, target, () => a.evaluate(() => window.releaseArchiveDelete()));
    await b.waitForFunction(() => window.sawWithheldClear);
    const reply = b.waitForResponse(turnResponse);
    await b.evaluate(() => window.releaseArchiveListResult());
    const prompt = await verifyModelReply(b, await reply, live, followup, modelCall);
    const history = prompt.split("[사용자 질문]")[0];
    assert.ok(history.includes(kept.question) && history.includes(kept.answer));
    assert.ok(!history.includes(old.question) && !history.includes(old.answer));
    await reloadHome(b);
    await assertCurrent(context, live);
    await assertArchivedTurns(b, [kept, followup]);
  } finally {
    releaseStatus.resolve();
    await b.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
    await a.evaluate(() => window.releaseArchiveDelete?.()).catch(() => {});
  }
}));

for (const failOrderRead of [false, true]) {
  test(`a reply received after an observed clear survives when its order read ${failOrderRead ? "fails once" : "succeeds"}`, { timeout: 45000 }, () => withContext(async context => {
    const owner = await context.newPage(), survivor = await context.newPage();
    const [old, crossing, followup] = modelTurns;
    const releaseStatus = Promise.withResolvers(), releaseReply = Promise.withResolvers(), heldReply = Promise.withResolvers();
    await open(owner);
    const original = await startWithBinding(owner);
    await ask(owner);
    await button(await list(owner), "모든 대화 기록 삭제").click();
    await owner.route("**/api/sessions/browser", async route => {
      await releaseStatus.promise;
      await route.continue().catch(() => {});
    });
    try {
      await open(survivor);
      const live = await startWithBinding(survivor);
      await askModel(survivor, live, old);
      const beforeCalls = modelPrompts.length;
      await survivor.route("**/api/turns", async route => {
        const response = await route.fetch();
        heldReply.resolve(response.status());
        await releaseReply.promise;
        await route.fulfill({ response }).catch(() => {});
      }, { times: 1 });
      await submitQuestion(survivor, crossing.question);
      assert.equal(await withinPhase(heldReply.promise, "waiting for the approved reply"), 200);
      await stallConfirmedDeletion(owner, survivor, original.sessionId);
      await finishPredecessorClear(owner, original, () => owner.evaluate(() => window.releaseArchiveDelete()));
      await chat(survivor).getByText(crossing.question, { exact: true }).waitFor({ state: "detached" });

      if (failOrderRead) await failNextTurnOrderRead(survivor);
      const delivered = survivor.waitForResponse(turnResponse);
      releaseReply.resolve();
      if (failOrderRead) await survivor.waitForFunction(() => window.failedTurnOrderRead);
      await verifyModelReply(survivor, await delivered, live, crossing, beforeCalls);
      const prompt = await askModel(survivor, live, followup);
      const history = prompt.split("[사용자 질문]")[0];
      assert.ok(history.includes(crossing.question) && history.includes(crossing.answer));
      assert.ok(!history.includes(old.question) && !history.includes(old.answer));
      await reloadHome(survivor);
      await assertCurrent(context, live);
      await assertArchivedTurns(survivor, [crossing, followup]);
    } finally {
      releaseReply.resolve();
      releaseStatus.resolve();
      await owner.evaluate(() => window.releaseArchiveDelete?.()).catch(() => {});
    }
  }));
}

for (const failOrderRead of [false, true]) {
  test(`a reply parsed before deletion stays deleted despite late dispatch completion when its order read ${failOrderRead ? "fails once" : "succeeds"}`, { timeout: 45000 }, () => withContext(async context => {
    const a = await context.newPage(), b = await context.newPage();
    const [, beforeClear, followup] = modelTurns;
    const resume = Promise.withResolvers();
    await open(a);
    const target = await startWithBinding(a);
    await ask(a);
    const drawer = await list(a);
    await button(drawer, "모든 대화 기록 삭제").click();
    await a.route("**/api/sessions/browser", async route => { await resume.promise; await route.continue().catch(() => {}); });
    try {
      await open(b);
      const live = await startWithBinding(b);
      await b.evaluate(id => {
        const get = IDBObjectStore.prototype.get, json = Response.prototype.json;
        IDBObjectStore.prototype.get = function(key, ...args) {
          const request = get.call(this, key, ...args), tx = this.transaction;
          if (this.name === "chats" && key === id && tx.mode === "readonly" && tx.objectStoreNames.length === 2 &&
              tx.objectStoreNames.contains("meta") && tx.db.name.endsWith(":sejong-chat-archive-v2")) {
            IDBObjectStore.prototype.get = get;
            request.addEventListener("success", () => {
              const complete = tx.oncomplete;
              // The transaction finishes normally. Hold only the scoped dispatch read's completion callback.
              tx.oncomplete = event => {
                window.releaseDispatchCompletion = () => {
                  delete window.releaseDispatchCompletion;
                  complete.call(tx, event);
                };
              };
            }, { once: true });
          }
          return request;
        };
        Response.prototype.json = async function(...args) {
          const body = await json.apply(this, args);
          if (this.url.endsWith("/api/turns")) {
            Response.prototype.json = json;
            // Signal on the next task, after the application's transport has consumed the parsed body.
            setTimeout(() => { window.parsedTurnAnswer = body.answer?.text; }, 0);
          }
          return body;
        };
      }, live.sessionId);
      if (failOrderRead) await b.route("**/api/turns", async route => {
        const response = await route.fetch();
        await failNextTurnOrderRead(b);
        await route.fulfill({ response });
      }, { times: 1 });
      const reply = b.waitForResponse(turnResponse);
      await submitQuestion(b, beforeClear.question);
      assert.equal((await reply).status(), 200);
      await b.waitForFunction(answer => !!window.releaseDispatchCompletion && window.parsedTurnAnswer === answer, beforeClear.answer);
      await chat(b).getByText(beforeClear.question, { exact: true }).waitFor();

      await finishPredecessorClear(a, target, () => button(drawer, "모두 삭제하기").click());
      await chat(b).getByText(beforeClear.question, { exact: true }).waitFor({ state: "detached" });
      assert.deepEqual(await b.evaluate(readArchiveRows), []);
      await watchForDeletedAnswer(b, beforeClear.answer);
      await b.evaluate(() => window.releaseDispatchCompletion());
      await b.locator("textarea#question:enabled").waitFor();
      if (failOrderRead) assert.equal(await b.evaluate(() => window.failedTurnOrderRead), true);
      const prompt = await askModel(b, live, followup);
      const history = prompt.split("[사용자 질문]")[0];
      assert.ok(!history.includes(beforeClear.question) && !history.includes(beforeClear.answer));
      assert.equal(await b.evaluate(() => window.deletedAnswerAppeared), false);
      await reloadHome(b);
      await assertCurrent(context, live);
      await assertArchivedTurns(b, [followup]);
    } finally {
      resume.resolve();
      await b.evaluate(() => window.releaseDispatchCompletion?.()).catch(() => {});
    }
  }));
}

async function checkDelayedArchiveAcknowledgement(context, { afterClear, missedNotice, failOrderRead, beforeResult = false }) {
  const owner = await context.newPage(), survivor = await context.newPage();
  const [old, crossing, followup] = modelTurns;
  const releaseStatus = Promise.withResolvers(), releaseReply = Promise.withResolvers(), replyReady = Promise.withResolvers();
  await controlArchiveNotifications(survivor);
  await open(owner);
  const target = await startWithBinding(owner);
  await ask(owner);
  const drawer = await list(owner);
  await button(drawer, "모든 대화 기록 삭제").click();
  await owner.route("**/api/sessions/browser", async route => {
    await releaseStatus.promise;
    await route.continue().catch(() => {});
  });

  async function clearPredecessor() {
    await finishPredecessorClear(owner, target, () => button(drawer, "모두 삭제하기").click());
    if (missedNotice) await survivor.waitForFunction(() => window.sawWithheldClear);
    else await chat(survivor).getByText(crossing.question, { exact: true }).waitFor({ state: "detached" });
  }

  try {
    await open(survivor);
    const live = await startWithBinding(survivor);
    await askModel(survivor, live, old);
    await survivor.route("**/api/turns", async route => {
      const response = await route.fetch();
      replyReady.resolve(response.status());
      await releaseReply.promise;
      await route.fulfill({ response }).catch(() => {});
    }, { times: 1 });
    await submitQuestion(survivor, crossing.question);
    assert.equal(await withinPhase(replyReady.promise, "waiting for the held model reply"), 200);
    await chat(survivor).getByText(crossing.question, { exact: true }).waitFor();
    if (missedNotice) await survivor.evaluate(() => { window.holdClearNotice = true; });
    if (afterClear) await clearPredecessor();

    await holdArchiveListResult(survivor);
    if (failOrderRead) await failNextTurnOrderRead(survivor, beforeResult);
    const delivered = survivor.waitForResponse(turnResponse);
    releaseReply.resolve();
    assert.equal((await (await delivered).json()).answer.text, crossing.answer);
    await survivor.waitForFunction(() => !!window.releaseArchiveListResult);
    if (failOrderRead) assert.equal(await survivor.evaluate(() => window.failedTurnOrderRead), true);
    if (!afterClear) {
      await watchForDeletedAnswer(survivor, crossing.answer);
      await clearPredecessor();
    }

    await survivor.evaluate(() => window.releaseArchiveListResult());
    await survivor.locator("textarea#question:enabled").waitFor();
    const expectedCount = afterClear ? 1 : 0;
    for (const text of [crossing.question, crossing.answer]) {
      assert.equal(await chat(survivor).getByText(text, { exact: true }).count(), expectedCount, text);
    }
    const prompt = await askModel(survivor, live, followup);
    const history = prompt.split("[사용자 질문]")[0];
    for (const text of [old.question, old.answer]) assert.ok(!history.includes(text), text);
    for (const text of [crossing.question, crossing.answer]) {
      assert.equal(history.split(text).length - 1, expectedCount, text);
    }
    if (!afterClear) assert.equal(await survivor.evaluate(() => window.deletedAnswerAppeared), false);

    await reloadHome(survivor);
    await assertCurrent(context, live);
    await assertArchivedTurns(survivor, afterClear ? [crossing, followup] : [followup]);
  } finally {
    releaseReply.resolve();
    releaseStatus.resolve();
    await survivor.evaluate(() => window.releaseArchiveListResult?.()).catch(() => {});
  }
}

for (const afterClear of [false, true]) {
  for (const missedNotice of [false, true]) {
    for (const failOrderRead of [false, true]) {
      const name = `delayed archive acknowledgement: reply ${afterClear ? "after" : "before"} clear, notice ${missedNotice ? "missed" : "received"}, order read ${failOrderRead ? "fails once" : "succeeds"}`;
      test(name, { timeout: 45000 }, () => withContext(context =>
        checkDelayedArchiveAcknowledgement(context, { afterClear, missedNotice, failOrderRead })));
    }
  }
}

for (const afterClear of [false, true]) {
  test(`missed clear and a read aborted before any result: reply ${afterClear ? "after" : "before"} clear`,
    { timeout: 45000 }, () => withContext(context =>
      checkDelayedArchiveAcknowledgement(context, { afterClear, missedNotice: true, failOrderRead: true, beforeResult: true })));
}
