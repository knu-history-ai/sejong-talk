import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { fixed, typed } from "../fixtures/integrated-conversation.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const basePath = process.env.SEJONG_BROWSER_BASE_PATH ?? "";
const preview = basePath !== "";
const requirePreviewContext = process.env.SEJONG_BROWSER_REQUIRE_PREVIEW_CONTEXT === "1";
assert.ok(!requirePreviewContext || preview, "The preview context contract requires a nonempty base path");
let directory;
let app;
let stub;
let browser;
let cleanupPromise;
let appLog = "";
const stubRequests = [];
const stubErrors = [];

async function stopApp() {
  if (!app || app.exitCode !== null || app.signalCode !== null) return;
  const exited = once(app, "exit");
  // Next launches a worker in this test's detached process group.
  const kill = (signal) => {
    try {
      if (process.platform === "win32") app.kill(signal);
      else process.kill(-app.pid, signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  kill("SIGTERM");
  const timeout = setTimeout(() => kill("SIGKILL"), 5000);
  try { await exited; } finally { clearTimeout(timeout); }
}

async function stopStub() {
  if (!stub?.listening) return;
  stub.closeAllConnections();
  await new Promise((resolve, reject) => stub.close((error) => error ? reject(error) : resolve()));
}

async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    const results = await Promise.allSettled([browser?.close(), stopApp(), stopStub()]);
    if (directory) await rm(directory, { recursive: true, force: true });
    const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, "Could not close browser-test resources");
  })();
  return cleanupPromise;
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => { void cleanup().finally(() => process.exit(code)); });
}

async function freePort() {
  const listener = createNetServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startStub() {
  stub = createHttpServer(async (request, response) => {
    try {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/api/generate");
      assert.match(request.headers["content-type"] || "", /^application\/json\b/);
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        assert.ok(body.length <= 100_000, "Stub request exceeded its size limit");
      }
      const payload = JSON.parse(body);
      assert.equal(payload.model, "qwen3.5:4b-q4_K_M");
      assert.equal(payload.stream, false);
      assert.equal(payload.think, false);
      assert.equal(payload.format, "json");
      const expectedFact = "- " + typed.fact.id + " | topic=" + typed.fact.topic +
        " | sources=" + typed.fact.sourceId + " | " + typed.fact.text;
      assert.ok(payload.prompt.includes(expectedFact), "Reviewed base fact missing from Ollama prompt");
      assert.ok(payload.prompt.includes("[사용자 질문]\n" + typed.question + "\n"), "Question missing from Ollama prompt");
      stubRequests.push({ method: request.method, path: request.url });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        response: JSON.stringify({ kind: "grounded", text: typed.answer, factIds: [typed.fact.id] }),
        prompt_eval_count: 20,
        eval_count: 5,
      }));
    } catch (error) {
      stubErrors.push(error.message);
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Local stub rejected request" }));
    }
  });
  stub.listen(0, "127.0.0.1");
  await once(stub, "listening");
  return "http://127.0.0.1:" + stub.address().port;
}

async function startApp(stubOrigin) {
  directory = await mkdtemp(join(tmpdir(), "sejong-browser-"));
  // Copy only runtime inputs: neither ignored .env files nor private data enter
  // the test app. Dependencies are shared read-only; Next output and DB are not.
  await Promise.all(["src", "public", "data", "package.json", "tsconfig.json", "next.config.ts", "postcss.config.mjs"]
    .map((name) => cp(join(root, name), join(directory, name), { recursive: true })));
  await symlink(join(root, "node_modules"), join(directory, "node_modules"), "dir");
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  app = spawn(process.execPath, [
    "node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port), "--webpack",
  ], {
    cwd: directory,
    detached: process.platform !== "win32",
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "development",
      NEXT_TELEMETRY_DISABLED: "1",
      REALTIME_POC_ENABLED: "1",
      NEXT_PUBLIC_SEJONG_BASE_PATH: basePath,
      APP_ORIGIN: origin,
      OLLAMA_BASE_URL: stubOrigin,
      OLLAMA_MODEL: "qwen3.5:4b-q4_K_M",
      OLLAMA_MAX_ATTEMPTS: "1",
      USAGE_DB_PATH: join(directory, "usage.sqlite"),
      USAGE_PROVIDER_PLANS: JSON.stringify({ "ollama:llm_generation": { mode: "free", maxCostMicros: 0 } }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const capture = (chunk) => { appLog = (appLog + chunk.toString()).slice(-30_000); };
  app.stdout.on("data", capture);
  app.stderr.on("data", capture);
  for (let attempt = 0; attempt < 120; attempt++) {
    if (app.exitCode !== null || app.signalCode !== null) throw new Error("Isolated Next server exited during startup");
    try {
      const response = await fetch(origin + basePath + "/realtime-poc", { signal: AbortSignal.timeout(2000) });
      if (response.ok) return origin;
    } catch { /* Server is still starting. */ }
    await delay(500);
  }
  throw new Error("Isolated Next server did not become ready");
}

async function setupContext(origin, { allowApi, allowSource }) {
  const context = await browser.newContext();
  const unexpected = [];
  let sourceNavigations = 0;
  await context.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (allowSource && url.href === fixed.source.url && request.isNavigationRequest()) {
      sourceNavigations++;
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<h1>모의 사료 원문</h1>" });
    }
    // Next's development font middleware uses a root URL even with basePath.
    if (url.origin === origin && url.pathname.startsWith("/__nextjs_font/") &&
      request.method() === "GET" && request.resourceType() === "font") return route.continue();
    if (url.origin === origin && url.pathname.startsWith(basePath + "/")) {
      const path = url.pathname.slice(basePath.length);
      const method = request.method();
      const readsPreviewSession = preview && path === "/api/sessions/browser" && method === "GET";
      const startsOrAsks = allowApi && method === "POST" && (
        ["/api/sessions", "/api/turns"].includes(path) ||
        (preview && ["/api/sessions/browser", "/api/sessions/prepare"].includes(path))
      );
      if (!path.startsWith("/api/") || readsPreviewSession || startsOrAsks) return route.continue();
    }
    unexpected.push(request.method() + " " + url.origin + url.pathname);
    return route.abort();
  });
  return { context, unexpected, getSourceNavigations: () => sourceNavigations };
}

function watchPage(page, errors) {
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => errors.push(error.message));
}

function button(page, name) {
  return page.getByRole("button", { name, exact: true });
}

async function enter(page) {
  const start = button(page, "세종대왕 만나기");
  try {
    await start.waitFor({ state: "visible", timeout: 8000 });
  } catch (cause) {
    throw new Error("통합 대화의 ‘세종대왕 만나기’ 버튼을 찾지 못했습니다: " + page.url(), { cause });
  }
  await start.click();
}

async function testSample(origin) {
  const { context, unexpected, getSourceNavigations } = await setupContext(origin, { allowApi: false, allowSource: true });
  const errors = [];
  try {
    const page = await context.newPage();
    watchPage(page, errors);
    const response = await page.goto(origin + basePath + "/realtime-poc?sample=1");
    assert.equal(response.status(), 200);
    await enter(page);
    await page.getByText("예시 대화", { exact: true }).waitFor();
    const conversation = page.getByRole("region", { name: "세종대왕과 이야기하기" });
    const textTurn = conversation.locator(".conversation-turn").filter({ hasText: fixed.question });
    await page.getByRole("textbox", { name: "이어서 궁금한 점을 물어보세요" }).fill(fixed.question);
    await button(page, "질문 보내기").click();
    const sourceButton = button(textTurn, "이 이야기의 출처 보기");
    await sourceButton.waitFor();
    const textAnswer = (await textTurn.locator(".answer-bubble p").innerText()).trim();
    for (const expected of fixed.answerCore) {
      assert.ok(textAnswer.includes(expected), "고정 글 답변의 핵심 내용이 다릅니다: " + expected);
    }

    await button(page, "말로 질문").click();
    const voicePanel = page.getByRole("region", { name: "음성 대화" });
    await button(voicePanel, "대화 시작").click();
    await voicePanel.getByRole("status").getByText("듣는 중", { exact: true }).waitFor();
    await voicePanel.getByRole("textbox", { name: "모의 음성 질문 내용" }).fill(fixed.voiceQuestion);
    await button(voicePanel, "음성 이벤트 보내기").click();
    await conversation.getByText(fixed.voiceQuestion, { exact: true }).waitFor();
    await conversation.getByText(fixed.voiceAnswer, { exact: true }).waitFor();

    await sourceButton.click();
    assert.equal(await sourceButton.getAttribute("aria-expanded"), "true");
    await textTurn.getByText(fixed.source.title, { exact: true }).waitFor();
    const sourceLink = textTurn.getByRole("link", { name: "원문 보기", exact: true });
    assert.equal(await sourceLink.getAttribute("href"), fixed.source.url);
    const [popup] = await Promise.all([page.waitForEvent("popup"), sourceLink.click()]);
    await popup.waitForURL(fixed.source.url);
    await popup.getByRole("heading", { name: "모의 사료 원문", exact: true }).waitFor();
    await popup.close();

    await button(page, "세종톡 소개 화면").click();
    await button(page.getByRole("dialog", { name: "첫 화면으로 돌아갈까요?" }), "보관하고 돌아가기").click();
    await button(page, "세종대왕 만나기").waitFor();
    await page.reload();
    await enter(page);
    await page.getByText("예시 대화", { exact: true }).waitFor();
    await button(page, "이전 대화").click();
    const history = page.getByRole("dialog", { name: "이전 대화" });
    await history.getByRole("button").filter({ hasText: fixed.question }).click();
    const turns = history.getByRole("article");
    await turns.first().waitFor();
    assert.equal(await turns.count(), 2);
    await turns.nth(0).getByText(fixed.question, { exact: true }).waitFor();
    await turns.nth(0).getByText(textAnswer, { exact: true }).waitFor();
    assert.equal(await turns.nth(0).getByRole("link", { name: "원문 보기", exact: true }).getAttribute("href"), fixed.source.url);
    await turns.nth(1).getByText(fixed.voiceQuestion, { exact: true }).waitFor();
    await turns.nth(1).getByText(fixed.voiceAnswer, { exact: true }).waitFor();
    assert.equal(getSourceNavigations(), 1);
    assert.deepEqual(unexpected, [], "Unexpected sample API or external requests");
    assert.deepEqual(errors, [], "Uncaught sample page errors");
    console.log("PASS: 고정 글 답변 핵심 → 모의 음성 → 출처 → 홈 → 이전 대화");
  } finally {
    await context.close();
  }
}

async function testTypedApi(origin) {
  const { context, unexpected } = await setupContext(origin, { allowApi: true, allowSource: false });
  const errors = [];
  try {
    const page = await context.newPage();
    watchPage(page, errors);
    const response = await page.goto(origin + basePath + "/realtime-poc");
    assert.equal(response.status(), 200);
    const postResponse = (path) => page.waitForResponse((item) =>
      item.url() === origin + basePath + path && item.request().method() === "POST");
    const [session, preparation] = await Promise.all([
      postResponse("/api/sessions"),
      preview ? postResponse("/api/sessions/prepare") : undefined,
      enter(page),
    ]);
    assert.equal(session.status(), 201, "Session HTTP status");
    const sessionRequest = session.request();
    assert.deepEqual(sessionRequest.postDataJSON(), { characterId: "sejong" });
    const activeSession = await session.json();
    assert.equal(activeSession.status, "created");
    if (preparation) {
      assert.equal(preparation.status(), 200, "Session preparation HTTP status");
      const prepared = await preparation.json();
      assert.equal(prepared.status, "prepared");
      assert.equal(prepared.sessionId, activeSession.sessionId);
      assert.equal(sessionRequest.headers()["x-sejong-session-id"], prepared.sessionId);
      const startId = sessionRequest.headers()["x-sejong-start-id"];
      assert.match(startId ?? "", /^[A-Za-z0-9_-]{1,128}$/);
      assert.equal(startId, preparation.request().headers()["x-sejong-start-id"]);
    }
    assert.equal(await page.getByText("예시 대화", { exact: true }).count(), 0);

    const conversation = page.getByRole("region", { name: "세종대왕과 이야기하기" });
    const turn = conversation.locator(".conversation-turn").filter({ hasText: typed.question });
    await page.getByRole("textbox", { name: "이어서 궁금한 점을 물어보세요" }).fill(typed.question);
    const [turnResponse] = await Promise.all([
      postResponse("/api/turns"),
      button(page, "질문 보내기").click(),
    ]);
    assert.equal(turnResponse.status(), 200, "Turn HTTP status");
    const turnRequest = turnResponse.request();
    const { contextAnswerIds, ...sent } = turnRequest.postDataJSON();
    assert.deepEqual(Object.keys(sent).sort(), ["requestId", "text"]);
    if (preview) {
      assert.ok(activeSession.generation && activeSession.sessionId);
      assert.equal(turnRequest.headers()["x-sejong-session-id"], activeSession.sessionId);
      assert.equal(turnRequest.headers()["x-sejong-generation"], activeSession.generation);
    }
    // The deployed preview sends retained answer IDs. A first turn has none.
    if (preview && (requirePreviewContext || contextAnswerIds !== undefined)) {
      assert.deepEqual(contextAnswerIds, [], "The first scoped turn must send an empty contextAnswerIds list");
    } else assert.equal(contextAnswerIds, undefined);
    assert.equal(sent.text, typed.question);
    assert.match(sent.requestId, /^[A-Za-z0-9_-]{1,128}$/);
    const result = await turnResponse.json();
    assert.equal(result.requestId, sent.requestId);
    assert.equal(result.operation, "turn");
    assert.equal(result.status, "approved");
    assert.equal(result.answer.kind, "grounded");
    assert.equal(result.answer.text, typed.answer);
    assert.deepEqual(result.answer.factIds, [typed.fact.id]);
    assert.deepEqual(result.answer.sources, [typed.source]);
    await turn.getByText(typed.answer, { exact: true }).waitFor({ state: "visible" });
    const sourceButton = button(turn, "이 이야기의 출처 보기");
    await sourceButton.click();
    assert.equal(await sourceButton.getAttribute("aria-expanded"), "true");
    await turn.getByText(typed.source.title, { exact: true }).waitFor({ state: "visible" });
    await turn.getByText(typed.source.institution, { exact: true }).waitFor({ state: "visible" });
    assert.equal(await turn.getByRole("link", { name: "원문 보기", exact: true }).getAttribute("href"), typed.source.url);
    assert.deepEqual(stubRequests, [{ method: "POST", path: "/api/generate" }]);
    assert.deepEqual(stubErrors, []);
    assert.deepEqual(unexpected, [], "Unexpected typed API or external requests");
    assert.deepEqual(errors, [], "Uncaught typed page errors");
    console.log("PASS: 실제 세션 201 → 실제 글 질문 200/approved → 로컬 스텁과 사료 출처 표시");
  } finally {
    await context.close();
  }
}

try {
  const stubOrigin = await startStub();
  const origin = await startApp(stubOrigin);
  browser = await chromium.launch({
    headless: true,
    ...(process.env.SEJONG_BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.SEJONG_BROWSER_EXECUTABLE_PATH } : {}),
  });
  console.log("Checking integrated browser flows at " + (basePath || "/"));
  await testSample(origin);
  await testTypedApi(origin);
} catch (error) {
  if (stubErrors.length) console.error("Local stub errors:", stubErrors);
  if (appLog) console.error("Isolated Next log:\n" + appLog);
  throw error;
} finally {
  await cleanup();
}
