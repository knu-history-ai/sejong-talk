import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PREVIEW_START_VERSION, PREVIEW_START_VERSION_HEADER } from "../../src/lib/app-scope.ts";

async function isolatedServer(t, prefix) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), "sejong-preview-session-test-"));
  let stop;
  t.after(async () => {
    try { await stop?.(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  for (const name of ["src", "next.config.ts", "package.json", "tsconfig.json", "data"]) {
    await cp(join(root, name), join(directory, name), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(directory, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const child = spawn(process.execPath, [
    "node_modules/next/dist/bin/next", "dev", "--webpack", "-H", "127.0.0.1", "-p", String(port),
  ], {
    cwd: directory,
    env: {
      PATH: process.env.PATH, NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1",
      APP_ORIGIN: origin, NEXT_PUBLIC_SEJONG_BASE_PATH: prefix, REALTIME_POC_ENABLED: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", chunk => { output = (output + chunk).slice(-8000); });
  }
  stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const fallback = setTimeout(() => child.kill("SIGKILL"), 3000);
    try { await exited; } finally { clearTimeout(fallback); }
  };
  const browserPath = "/api/sessions/browser";
  function call(path, method = "GET", { body, cookie, headers = {}, signal } = {}) {
    return fetch(origin + prefix + path, {
      method, signal,
      headers: { origin, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }
  let ready = false;
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) break;
    try {
      const response = await call(browserPath, "GET", { signal: AbortSignal.timeout(500) });
      if (response.status === (prefix ? 401 : 404)) { ready = true; break; }
    } catch { /* Waiting for the isolated server. */ }
    await delay(100);
  }
  assert.ok(ready, output);
  return { call, browserPath, origin };
}

test("preview routes share the browser generation and gate the realtime token", { timeout: 60_000 }, async t => {
  const prefix = "/preview-session-test";
  const { call, browserPath } = await isolatedServer(t, prefix);
  const voicePath = "/api/realtime-poc/token";
  let reply = await call(voicePath, "POST");
  assert.equal(reply.status, 401);
  assert.equal((await reply.json()).code, "SESSION_EXPIRED");

  reply = await call(browserPath, "POST", { body: { bootstrapId: "a".repeat(64) } });
  assert.equal(reply.status, 200);
  const setCookie = reply.headers.get("set-cookie");
  assert.match(setCookie, /^sejong_preview_session=v2\.[A-Za-z0-9_-]{43};/);
  assert.ok(setCookie.includes("Path=" + prefix));
  const cookie = setCookie.split(";")[0];
  const readyBrowser = await reply.json();
  assert.deepEqual(await (await call(browserPath, "GET", { cookie })).json(), readyBrowser);

  const startHeaders = {
    "x-sejong-generation": readyBrowser.generation, "x-sejong-start-id": randomUUID(),
    [PREVIEW_START_VERSION_HEADER]: PREVIEW_START_VERSION,
  };
  const character = { characterId: "sejong" };
  reply = await call("/api/sessions", "POST", { body: character, cookie, headers: startHeaders });
  assert.equal(reply.status, 409, "a client cannot commit an unprepared attempt");
  reply = await call("/api/sessions/prepare", "POST", { body: character, cookie, headers: startHeaders });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("set-cookie"), null);
  const proposal = await reply.json();
  assert.equal(proposal.status, "prepared");
  assert.deepEqual(await (await call("/api/sessions/prepare", "POST", { body: character, cookie, headers: startHeaders })).json(), proposal);
  const commitHeaders = { ...startHeaders, "x-sejong-session-id": proposal.sessionId };
  reply = await call("/api/sessions", "POST", { body: character, cookie, headers: commitHeaders });
  assert.equal(reply.status, 201);
  assert.equal(reply.headers.get("set-cookie"), null);
  const session = await reply.json();
  assert.equal(session.sessionId, proposal.sessionId);
  reply = await call("/api/sessions/prepare", "POST", { body: character, cookie, headers: startHeaders });
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), session);
  reply = await call("/api/sessions", "POST", { body: character, cookie, headers: commitHeaders });
  assert.equal(reply.status, 201);
  assert.deepEqual(await reply.json(), session);
  const bound = { "x-sejong-generation": session.generation, "x-sejong-session-id": session.sessionId };
  for (const headers of [
    { "x-sejong-generation": session.generation },
    { "x-sejong-session-id": session.sessionId },
    { ...bound, "x-sejong-generation": readyBrowser.generation },
  ]) {
    reply = await call(voicePath, "POST", { cookie, headers });
    assert.equal(reply.status, 401);
    assert.equal((await reply.json()).code, "SESSION_EXPIRED");
  }
  reply = await call(voicePath, "POST", { cookie, headers: bound });
  assert.equal(reply.status, 503);
  assert.equal((await reply.json()).code, "REALTIME_POC_DISABLED");

  const replacementHeaders = {
    ...startHeaders, "x-sejong-generation": session.generation, "x-sejong-start-id": randomUUID(),
  };
  reply = await call("/api/sessions/prepare", "POST", { body: character, cookie, headers: replacementHeaders });
  const replacementProposal = await reply.json();
  assert.equal(reply.status, 200);
  assert.equal(replacementProposal.status, "prepared");
  assert.equal((await call(voicePath, "POST", { cookie, headers: bound })).status, 503);
  reply = await call("/api/sessions", "POST", { body: character, cookie,
    headers: { ...replacementHeaders, "x-sejong-session-id": randomUUID() } });
  assert.equal(reply.status, 409);
  assert.equal((await call(voicePath, "POST", { cookie, headers: bound })).status, 503);
  reply = await call("/api/sessions", "POST", { body: character, cookie,
    headers: { ...replacementHeaders, "x-sejong-session-id": replacementProposal.sessionId } });
  assert.equal(reply.status, 201);
  const replacement = await reply.json();
  assert.equal((await call(voicePath, "POST", { cookie, headers: bound })).status, 401);
  const replacementBound = { "x-sejong-generation": replacement.generation, "x-sejong-session-id": replacement.sessionId };
  assert.equal((await call(voicePath, "POST", { cookie, headers: replacementBound })).status, 503);

  reply = await call("/api/sessions/current", "DELETE", { cookie, headers: replacementBound });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("set-cookie"), null);
  assert.equal((await call(voicePath, "POST", { cookie, headers: replacementBound })).status, 401);
});

test("root HTTP keeps normal session creation and does not expose preview preparation", { timeout: 60_000 }, async t => {
  const { call } = await isolatedServer(t, "");
  const body = { characterId: "sejong" };
  const prepared = await call("/api/sessions/prepare", "POST", { body });
  assert.equal(prepared.status, 404);
  assert.equal(prepared.headers.get("set-cookie"), null);
  const created = await call("/api/sessions", "POST", { body });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).status, "created");
  const cookie = created.headers.get("set-cookie")?.split(";")[0];
  assert.match(cookie, /^sejong_session=[A-Za-z0-9_-]{43}$/);
  const replacement = await call("/api/sessions", "POST", { body, cookie });
  assert.equal(replacement.status, 201);
  assert.notEqual(replacement.headers.get("set-cookie")?.split(";")[0], cookie);
});
