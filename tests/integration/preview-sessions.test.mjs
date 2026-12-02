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

test("preview routes share the browser generation and gate the realtime token", { timeout: 60_000 }, async t => {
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
  await symlink(join(root, "node_modules"), join(directory, "node_modules"), "dir");
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const prefix = "/preview-session-test";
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
  const voicePath = "/api/realtime-poc/token";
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
      if (response.status === 401) { ready = true; break; }
    } catch { /* Waiting for the isolated server. */ }
    await delay(100);
  }
  assert.ok(ready, output);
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
    "x-sejong-generation": readyBrowser.generation, "x-sejong-start-id": randomUUID(), "x-sejong-start-version": "1",
  };
  reply = await call("/api/sessions", "POST", { body: { characterId: "sejong" }, cookie, headers: startHeaders });
  assert.equal(reply.status, 201);
  assert.equal(reply.headers.get("set-cookie"), null);
  const session = await reply.json();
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

  reply = await call("/api/sessions/current", "DELETE", { cookie, headers: bound });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("set-cookie"), null);
  assert.equal((await call(voicePath, "POST", { cookie, headers: bound })).status, 401);
});
