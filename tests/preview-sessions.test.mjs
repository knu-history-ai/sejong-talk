import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server.js";
import {
  browserSessionResponse, createSessionResponse, deleteSessionResponse, requireSession,
} from "../src/server/sessions/http.ts";
import { IDLE_TIMEOUT_MS, SessionStore } from "../src/server/sessions/store.ts";
import { PREVIEW_START_VERSION, PREVIEW_START_VERSION_HEADER } from "../src/lib/app-scope.ts";

const config = {
  origin: "https://sejong.example", secure: true, cookieName: "__Secure-sejong_preview_session", cookiePath: "/preview",
};
const identity = "a".repeat(64);
const endPoint = "/api/sessions/browser";

function request(path, { method = "GET", origin = config.origin, cookie, headers = {}, body } = {}) {
  return new NextRequest(config.origin + config.cookiePath + path, {
    method, headers: { origin, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

function harness() {
  let now = 1_800_000_000_000;
  let store = new SessionStore({ now: () => now, maxSessions: 1 });
  return {
    advance(ms) { now += ms; },
    restart() { store = new SessionStore({ now: () => now, maxSessions: 1 }); },
    bootstrap(id = identity, cookie, origin) {
      return browserSessionResponse(request(endPoint, { method: "POST", cookie, origin, body: { bootstrapId: id } }), store, config);
    },
    current(cookie) { return browserSessionResponse(request(endPoint, { cookie }), store, config); },
    start(cookie, generation, id = randomUUID(), headers, version = PREVIEW_START_VERSION) {
      return createSessionResponse(request("/api/sessions", {
        method: "POST", cookie, body: { characterId: "sejong" },
        headers: {
          ...(generation ? { "x-sejong-generation": generation } : {}),
          "x-sejong-start-id": id,
          ...(version === null ? {} : { [PREVIEW_START_VERSION_HEADER]: version }),
          ...headers,
        },
      }), store, config);
    },
    streamed(request) { return createSessionResponse(request, store, config); },
    remove(cookie, generation, sessionId) {
      return deleteSessionResponse(request("/api/sessions/current", {
        method: "DELETE", cookie, headers: {
          ...(generation ? { "x-sejong-generation": generation } : {}),
          ...(sessionId ? { "x-sejong-session-id": sessionId } : {}),
        },
      }), store, config);
    },
    auth(cookie, generation, sessionId, opts) {
      return requireSession(request("/api/turns", {
        method: "POST", cookie, headers: {
          ...(generation ? { "x-sejong-generation": generation } : {}),
          ...(sessionId ? { "x-sejong-session-id": sessionId } : {}),
        },
      }), store, config, opts);
    },
  };
}

async function error(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).code, code);
  assert.equal(response.headers.get("set-cookie"), null);
}

async function bootstrap(h) {
  const response = await h.bootstrap();
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const initial = await response.json();
  return { cookie, generation: initial.generation };
}

test("concurrent first tabs bootstrap the same opaque cookie and confirm the generation by GET", async () => {
  const h = harness();
  const [first, second] = await Promise.all([h.bootstrap(), h.bootstrap()]);
  assert.equal(first.status, 200);
  const header = first.headers.get("set-cookie");
  assert.equal(second.headers.get("set-cookie"), header);
  assert.match(header, /^__Secure-sejong_preview_session=v2\.[A-Za-z0-9_-]{43};/);
  assert.match(header, /Path=\/preview/);
  for (const flag of ["Secure", "HttpOnly", "SameSite=strict"]) assert.ok(header.includes(flag));
  assert.ok(!header.includes(identity));
  const state = await first.json();
  assert.deepEqual(state, { status: "current", generation: state.generation, session: null });
  assert.deepEqual(await second.json(), state);
  const get = await h.current(header.split(";")[0]);
  assert.equal(get.headers.get("cache-control"), "no-store");
  assert.equal(get.headers.get("set-cookie"), null);
  assert.deepEqual(await get.json(), state);
  await error(await h.bootstrap("b".repeat(64), header.split(";")[0]), 409, "REQUEST_CONFLICT");
  await error(await h.bootstrap(identity.toUpperCase()), 400, "INVALID_INPUT");
  await error(await h.bootstrap(identity, undefined, "https://elsewhere.example"), 403, "FORBIDDEN");
});

test("missing and legacy preview identities fail closed, and bootstrap has a hard bound", async () => {
  const h = harness();
  await error(await h.current(), 401, "SESSION_EXPIRED");
  const legacy = config.cookieName + "=" + "z".repeat(43);
  await error(await h.current(legacy), 401, "SESSION_EXPIRED");
  await error(await h.start(legacy, "old"), 401, "SESSION_EXPIRED");
  await error(h.remove(legacy, "old", "old"), 401, "SESSION_EXPIRED");
  const root = { ...config, cookiePath: undefined };
  const rootResponse = await browserSessionResponse(request(endPoint), new SessionStore(), root);
  assert.equal(rootResponse.status, 404);
  assert.equal(rootResponse.headers.get("set-cookie"), null);

  for (let n = 0; n < 1000; n++) {
    const id = n.toString(16).padStart(64, "0");
    assert.equal((await h.bootstrap(id)).status, 200);
  }
  await error(await h.bootstrap(), 503, "UNAVAILABLE");
  assert.equal((await h.bootstrap("0".repeat(64))).status, 200);
  h.advance(24 * 60 * 60 * 1000);
  assert.equal((await h.bootstrap()).status, 200);
});

test("preview CAS accepts no start proof, rejects a delayed start and replays only the current result", async () => {
  const h = harness();
  const { cookie, generation } = await bootstrap(h);
  let stream;
  const pending = h.streamed(new NextRequest(config.origin + config.cookiePath + "/api/sessions", {
    method: "POST", duplex: "half",
    headers: { origin: config.origin, cookie, "content-type": "application/json",
      "x-sejong-generation": generation, "x-sejong-start-id": randomUUID(),
      [PREVIEW_START_VERSION_HEADER]: PREVIEW_START_VERSION },
    body: new ReadableStream({ start(controller) { stream = controller; } }),
  }));
  const id = randomUUID();
  const first = await h.start(cookie, generation, id);
  assert.equal(first.status, 201);
  assert.equal(first.headers.get("set-cookie"), null);
  const result = await first.json();
  assert.notEqual(result.generation, generation);
  const repeatedBootstrap = await h.bootstrap(identity, cookie);
  assert.equal(repeatedBootstrap.headers.get("set-cookie").split(";")[0], cookie);
  assert.deepEqual(await repeatedBootstrap.json(), await (await h.current(cookie)).json());
  stream.enqueue(new TextEncoder().encode('{"characterId":"sejong"}'));
  stream.close();
  await error(await pending, 409, "REQUEST_CONFLICT");
  assert.deepEqual(await (await h.start(cookie, generation, id, { "x-sejong-start-proof": "ignored" })).json(), result);
  await error(await h.start(cookie, undefined, randomUUID()), 409, "REQUEST_CONFLICT");

  const old = h.auth(cookie, result.generation, result.sessionId);
  const replacement = await h.start(cookie, result.generation);
  assert.equal(replacement.status, 201, "the same browser can replace its session at capacity");
  assert.equal(old.signal.aborted, true);
  await error(await h.start(cookie, generation, id), 409, "REQUEST_CONFLICT");
});

test("outdated start requests cannot replace an active preview session with the current generation", async () => {
  const h = harness();
  const { cookie, generation } = await bootstrap(h);
  const active = await (await h.start(cookie, generation)).json();
  const handle = h.auth(cookie, active.generation, active.sessionId);
  for (const version of [null, "1"]) {
    const response = await h.start(cookie, active.generation, randomUUID(), {}, version);
    assert.equal(response.status, 409);
    assert.equal(response.headers.get("set-cookie"), null);
    const body = await response.json();
    assert.equal(body.code, "CLIENT_UPDATE_REQUIRED");
    assert.match(body.message, /새로고침/);
    assert.equal(handle.signal.aborted, false);
    const current = await (await h.current(cookie)).json();
    assert.equal(current.generation, active.generation);
    assert.equal(current.session.sessionId, active.sessionId);
  }
});

test("GET recovers a lost start response near 30 minutes, and expiry never resurrects the attempt", async () => {
  const h = harness();
  const { cookie, generation } = await bootstrap(h);
  const id = randomUUID();
  const original = await (await h.start(cookie, generation, id)).json();
  h.advance(IDLE_TIMEOUT_MS - 1);
  const recovered = await (await h.current(cookie)).json();
  const { generation: createdGeneration, ...session } = original;
  assert.deepEqual(recovered, { status: "current", generation: createdGeneration, session });
  assert.deepEqual(await (await h.start(cookie, generation, id)).json(), original);
  h.advance(1);
  const expired = await (await h.current(cookie)).json();
  assert.equal(expired.session, null);
  assert.notEqual(expired.generation, createdGeneration);
  await error(await h.start(cookie, generation, id), 409, "REQUEST_CONFLICT");
  await error(await h.start(cookie, expired.generation, id), 409, "REQUEST_CONFLICT");
  assert.equal((await h.start(cookie, expired.generation)).status, 201);
});

test("session operations bind both headers before touch, and DELETE cannot disturb a replacement", async () => {
  const h = harness();
  const boot = await bootstrap(h);
  const { cookie } = boot;
  const id = randomUUID();
  const first = await (await h.start(cookie, boot.generation)).json();
  const second = await (await h.start(cookie, first.generation, id)).json();
  h.advance(5_000);
  const expectExpired = { code: "SESSION_EXPIRED" };
  for (const [generation, sessionId] of [
    [undefined, second.sessionId], [first.generation, second.sessionId],
    [second.generation, undefined], [second.generation, first.sessionId],
  ]) {
    assert.throws(() => h.auth(cookie, generation, sessionId), expectExpired);
    await error(h.remove(cookie, generation, sessionId), 409, "REQUEST_CONFLICT");
  }
  const otherReply = await h.bootstrap("b".repeat(64));
  const otherCookie = otherReply.headers.get("set-cookie").split(";")[0];
  assert.throws(() => h.auth(otherCookie, second.generation, second.sessionId), expectExpired);
  await error(h.remove(otherCookie, second.generation, second.sessionId), 409, "REQUEST_CONFLICT");

  const publicIdCookie = config.cookieName + "=" + second.sessionId;
  assert.throws(() => h.auth(publicIdCookie, second.generation, second.sessionId), expectExpired);
  const handle = h.auth(cookie, second.generation, second.sessionId, { touch: false });
  assert.equal(new Date(handle.assertActive().expiresAt).toISOString(), second.expiresAt);
  const touched = h.auth(cookie, second.generation, second.sessionId);
  assert.ok(touched.assertActive().expiresAt > Date.parse(second.expiresAt));

  const removed = h.remove(cookie, second.generation, second.sessionId);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { status: "deleted" });
  assert.equal(removed.headers.get("set-cookie"), null);
  assert.equal(handle.signal.aborted, true);
  const current = await (await h.current(cookie)).json();
  assert.equal(current.session, null);
  assert.notEqual(current.generation, second.generation);
  await error(await h.start(cookie, first.generation, id), 409, "REQUEST_CONFLICT");
  await error(h.remove(cookie, second.generation, second.sessionId), 409, "REQUEST_CONFLICT");
});

test("a restart rejects old browser cookies and rebootstrap gets a new epoch", async () => {
  const h = harness();
  const first = await bootstrap(h);
  const start = await (await h.start(first.cookie, first.generation)).json();
  h.restart();
  await error(await h.current(first.cookie), 401, "SESSION_EXPIRED");
  const renewedResponse = await h.bootstrap(identity, first.cookie);
  const newCookie = renewedResponse.headers.get("set-cookie").split(";")[0];
  const renewed = await renewedResponse.json();
  assert.notEqual(newCookie, first.cookie);
  assert.notEqual(renewed.generation, start.generation);
  assert.deepEqual(await (await h.current(newCookie)).json(), renewed);
  assert.equal(renewed.session, null);
  await error(await h.start(newCookie, start.generation), 409, "REQUEST_CONFLICT");
  await error(h.remove(newCookie, start.generation, start.sessionId), 409, "REQUEST_CONFLICT");
});
