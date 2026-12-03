import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server.js";
import {
  browserSessionResponse, createSessionResponse, deleteSessionResponse, prepareSessionResponse, requireSession,
} from "../src/server/sessions/http.ts";
import { ABSOLUTE_TIMEOUT_MS, IDLE_TIMEOUT_MS, SessionStore } from "../src/server/sessions/store.ts";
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
  function startRequest(path, cookie, generation, id, headers = {}, version = PREVIEW_START_VERSION) {
    return request(path, {
      method: "POST", cookie, body: { characterId: "sejong" },
      headers: {
        ...(generation ? { "x-sejong-generation": generation } : {}),
        "x-sejong-start-id": id,
        ...(version === null ? {} : { [PREVIEW_START_VERSION_HEADER]: version }),
        ...headers,
      },
    });
  }
  return {
    advance(ms) { now += ms; },
    restart() { store = new SessionStore({ now: () => now, maxSessions: 1 }); },
    bootstrap(id = identity, cookie, origin) {
      return browserSessionResponse(request(endPoint, { method: "POST", cookie, origin, body: { bootstrapId: id } }), store, config);
    },
    current(cookie) { return browserSessionResponse(request(endPoint, { cookie }), store, config); },
    prepare(cookie, generation, id = randomUUID(), headers, version = PREVIEW_START_VERSION) {
      return prepareSessionResponse(startRequest("/api/sessions/prepare", cookie, generation, id, headers, version), store, config);
    },
    commit(cookie, generation, id, sessionId, headers, version = PREVIEW_START_VERSION) {
      return createSessionResponse(startRequest("/api/sessions", cookie, generation, id, {
        ...(sessionId ? { "x-sejong-session-id": sessionId } : {}), ...headers,
      }, version), store, config);
    },
    async start(cookie, generation, id = randomUUID(), headers, version = PREVIEW_START_VERSION) {
      const prepared = await this.prepare(cookie, generation, id, headers, version);
      if (prepared.status !== 200) return prepared;
      const result = await prepared.json();
      return this.commit(cookie, generation, id, result.sessionId, headers, version);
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
  const rootPrepare = await prepareSessionResponse(request("/api/sessions/prepare", {
    method: "POST", body: { characterId: "sejong" },
  }), new SessionStore(), root);
  assert.equal(rootPrepare.status, 404);
  assert.equal(rootPrepare.headers.get("set-cookie"), null);
  const rootCreate = await createSessionResponse(request("/api/sessions", {
    method: "POST", body: { characterId: "sejong" },
  }), new SessionStore(), root);
  assert.equal(rootCreate.status, 201);
  assert.equal((await rootCreate.json()).status, "created");
  assert.match(rootCreate.headers.get("set-cookie"), /Path=\//);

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
  const delayedId = randomUUID();
  const delayed = await (await h.prepare(cookie, generation, delayedId)).json();
  let stream;
  const pending = h.streamed(new NextRequest(config.origin + config.cookiePath + "/api/sessions", {
    method: "POST", duplex: "half",
    headers: { origin: config.origin, cookie, "content-type": "application/json",
      "x-sejong-generation": generation, "x-sejong-start-id": delayedId,
      "x-sejong-session-id": delayed.sessionId,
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

test("prepare keeps the old session alive and commit requires its browser-bound proposal", async () => {
  const h = harness();
  const { cookie, generation } = await bootstrap(h);
  const initial = await (await h.start(cookie, generation)).json();
  const old = h.auth(cookie, initial.generation, initial.sessionId, { touch: false });
  const attempt = randomUUID();
  const preparedResponse = await h.prepare(cookie, initial.generation, attempt);
  assert.equal(preparedResponse.status, 200);
  assert.equal(preparedResponse.headers.get("cache-control"), "no-store");
  assert.equal(preparedResponse.headers.get("set-cookie"), null);
  const proposal = await preparedResponse.json();
  assert.deepEqual(Object.keys(proposal).sort(), ["sessionId", "status"]);
  assert.equal(proposal.status, "prepared");
  assert.match(proposal.sessionId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.deepEqual(await (await h.prepare(cookie, initial.generation, attempt)).json(), proposal);
  assert.equal(old.signal.aborted, false);
  assert.equal(old.assertActive().sessionId, initial.sessionId);
  assert.equal((await (await h.current(cookie)).json()).session.sessionId, initial.sessionId);

  await error(await h.commit(cookie, initial.generation, attempt), 409, "REQUEST_CONFLICT");
  await error(await h.commit(cookie, initial.generation, attempt, randomUUID()), 409, "REQUEST_CONFLICT");
  await error(await h.commit(cookie, "wrong-generation", attempt, proposal.sessionId), 409, "REQUEST_CONFLICT");
  await error(await h.commit(cookie, initial.generation, randomUUID(), proposal.sessionId), 409, "REQUEST_CONFLICT");
  const otherResponse = await h.bootstrap("b".repeat(64));
  const otherCookie = otherResponse.headers.get("set-cookie").split(";")[0];
  const otherGeneration = (await otherResponse.json()).generation;
  await error(await h.commit(otherCookie, initial.generation, attempt, proposal.sessionId), 409, "REQUEST_CONFLICT");
  const otherProposal = await (await h.prepare(otherCookie, otherGeneration, attempt)).json();
  assert.notEqual(otherProposal.sessionId, proposal.sessionId);
  await error(await h.commit(otherCookie, otherGeneration, attempt, proposal.sessionId), 409, "REQUEST_CONFLICT");
  await error(await h.commit(otherCookie, otherGeneration, attempt, otherProposal.sessionId), 503, "UNAVAILABLE");
  assert.deepEqual(await (await h.prepare(otherCookie, otherGeneration, attempt)).json(), otherProposal);
  assert.equal(old.signal.aborted, false);
  assert.equal(old.assertActive().sessionId, initial.sessionId);

  const committedResponse = await h.commit(cookie, initial.generation, attempt, proposal.sessionId);
  assert.equal(committedResponse.status, 201);
  const committed = await committedResponse.json();
  assert.equal(committed.status, "created");
  assert.equal(committed.sessionId, proposal.sessionId);
  assert.notEqual(committed.generation, initial.generation);
  assert.equal(old.signal.aborted, true);
  h.advance(5_000);
  h.auth(cookie, committed.generation, committed.sessionId); // Touch must not change the receipt.
  const preparedReplay = await h.prepare(cookie, initial.generation, attempt);
  assert.equal(preparedReplay.status, 200);
  assert.deepEqual(await preparedReplay.json(), committed);
  const committedReplay = await h.commit(cookie, initial.generation, attempt, proposal.sessionId);
  assert.equal(committedReplay.status, 201);
  assert.deepEqual(await committedReplay.json(), committed);
  await error(await h.prepare(cookie, committed.generation, attempt), 409, "REQUEST_CONFLICT");
  await error(await h.commit(cookie, initial.generation, attempt, randomUUID()), 409, "REQUEST_CONFLICT");
});

test("competing proposals recheck generation and cannot replay after replacement or deletion", async () => {
  const h = harness();
  const { cookie, generation } = await bootstrap(h);
  const firstId = randomUUID(), secondId = randomUUID();
  const first = await (await h.prepare(cookie, generation, firstId)).json();
  const second = await (await h.prepare(cookie, generation, secondId)).json();
  assert.notEqual(first.sessionId, second.sessionId);
  const winner = await (await h.commit(cookie, generation, secondId, second.sessionId)).json();
  const active = h.auth(cookie, winner.generation, winner.sessionId);
  await error(await h.commit(cookie, generation, firstId, first.sessionId), 409, "REQUEST_CONFLICT");
  await error(await h.prepare(cookie, generation, firstId), 409, "REQUEST_CONFLICT");
  await error(await h.prepare(cookie, winner.generation, firstId), 409, "REQUEST_CONFLICT");
  assert.equal(active.signal.aborted, false);
  const replacement = await (await h.start(cookie, winner.generation)).json();
  await error(await h.prepare(cookie, generation, secondId), 409, "REQUEST_CONFLICT");
  await error(await h.commit(cookie, generation, secondId, second.sessionId), 409, "REQUEST_CONFLICT");
  assert.equal((await h.remove(cookie, replacement.generation, replacement.sessionId)).status, 200);
  await error(await h.prepare(cookie, generation, secondId), 409, "REQUEST_CONFLICT");
});

test("bounded proposals allow existing commits at capacity and expire without invalidating sessions", async () => {
  const h = harness();
  const { cookie, generation } = await bootstrap(h);
  const initial = await (await h.start(cookie, generation)).json();
  const active = h.auth(cookie, initial.generation, initial.sessionId, { touch: false });
  const firstId = randomUUID();
  const first = await (await h.prepare(cookie, initial.generation, firstId)).json();
  // The initial committed start and first proposal consume two of 1000 rows.
  for (let n = 0; n < 998; n++) {
    assert.equal((await h.prepare(cookie, initial.generation)).status, 200);
  }
  await error(await h.prepare(cookie, initial.generation), 503, "UNAVAILABLE");
  assert.deepEqual(await (await h.prepare(cookie, initial.generation, firstId)).json(), first);
  assert.equal(active.signal.aborted, false);
  const committed = await h.commit(cookie, initial.generation, firstId, first.sessionId);
  assert.equal(committed.status, 201);
  assert.equal(active.signal.aborted, true);
  const receipt = await committed.json();
  await error(await h.prepare(cookie, receipt.generation), 503, "UNAVAILABLE");
  h.advance(ABSOLUTE_TIMEOUT_MS);
  const current = await (await h.current(cookie)).json();
  assert.equal(current.session, null);
  assert.equal((await h.prepare(cookie, current.generation)).status, 200);
  await error(await h.commit(cookie, initial.generation, firstId, first.sessionId), 409, "REQUEST_CONFLICT");
});

test("a late commit remains replayable for the active session's lifetime", async () => {
  const h = harness();
  const { cookie, generation } = await bootstrap(h);
  const id = randomUUID();
  const proposal = await (await h.prepare(cookie, generation, id)).json();
  h.advance(ABSOLUTE_TIMEOUT_MS - 1);
  const committed = await (await h.commit(cookie, generation, id, proposal.sessionId)).json();
  h.advance(1);
  assert.deepEqual(await (await h.prepare(cookie, generation, id)).json(), committed);
  assert.deepEqual(await (await h.commit(cookie, generation, id, proposal.sessionId)).json(), committed);
  assert.equal(h.auth(cookie, committed.generation, committed.sessionId).assertActive().sessionId, committed.sessionId);
});

test("outdated start requests cannot replace an active preview session with the current generation", async () => {
  const h = harness();
  const { cookie, generation } = await bootstrap(h);
  const active = await (await h.start(cookie, generation)).json();
  const handle = h.auth(cookie, active.generation, active.sessionId);
  for (const version of [null, "1", "2", "3"].filter(value => value !== PREVIEW_START_VERSION)) {
    const attempt = randomUUID();
    const responses = [
      await h.prepare(cookie, active.generation, attempt, {}, version),
      await h.commit(cookie, active.generation, attempt, randomUUID(), {}, version),
    ];
    for (const response of responses) {
      assert.equal(response.status, 409);
      assert.equal(response.headers.get("set-cookie"), null);
      const body = await response.json();
      assert.equal(body.code, "CLIENT_UPDATE_REQUIRED");
      assert.match(body.message, /새로고침/);
    }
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
