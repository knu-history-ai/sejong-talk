import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load-ts.mjs";

const { sanitizeDebugRows, summarizeDebugRows, parseDebugReport, readDebugRows, writeDebugRow, pruneDebugStorage, debugStorageKey, DEBUG_TTL_MS } = loadTs("src/features/realtime-voice/debug-metrics.ts");
const now = Date.now();
const row = (index, audioDataMs = 500, status = "approved") => ({
  id: index.toString(16).padStart(64, "0"), number: index, capturedAt: now,
  micToFinalMs: null, audioDataMs, speakingMs: null, speakerStartMs: null,
  client: "audio-detected", serverRead: "complete",
  server: { status, finished: true, retrievalMs: 0, bedrockMs: 300, validationMs: 5, totalMs: 305, firstTextMs: 310 },
});

test("stores an allowlist and never turns missing, negative or non-finite measurements into zero", () => {
  const [clean] = sanitizeDebugRows([{
    ...row(1), question: "private question", answer: "private answer", token: "secret",
    micToFinalMs: -1, audioDataMs: Infinity, speakingMs: "500", speakerStartMs: 17,
    server: { ...row(1).server, question: "secret", token: "secret" },
  }]);
  assert.equal(clean.micToFinalMs, null);
  assert.equal(clean.audioDataMs, null);
  assert.equal(clean.speakingMs, null);
  assert.equal(clean.speakerStartMs, null);
  assert.equal(clean.server.retrievalMs, 0);
  assert.equal(JSON.stringify(clean).includes("secret"), false);
  assert.equal("question" in clean, false);
});

test("latency percentiles use approved measured turns and retain failure/missing counts", () => {
  const summary = summarizeDebugRows([row(1, 100), row(2, 300), row(3, null), row(4, 9, "failed"), row(5, 8, "cancelled"), { ...row(6), server: null }]);
  assert.deepEqual(summary, { total: 6, approved: 3, failed: 1, blocked: 0, cancelled: 1, unconfirmed: 1, audioMeasured: 2, p50: 100, p90: 300 });
  assert.equal(summarizeDebugRows([]).p50, null);
});

test("session and generation produce separate non-credential storage keys", async () => {
  const a = await debugStorageKey("session-a", "generation-a", "/sejong-latency");
  const b = await debugStorageKey("session-b", "generation-a", "/sejong-latency");
  const c = await debugStorageKey("session-a", "generation-b", "/sejong-latency");
  assert.notEqual(a, b); assert.notEqual(a, c);
  assert.equal(a.includes("session-a"), false);
});

test("upserts one turn without copying private fields and prunes expired scoped records", () => {
  const map = new Map();
  const storage = {
    get length() { return map.size; }, key: index => [...map.keys()][index],
    getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key),
  };
  const key = "sejong-voice-debug:/sejong-latency:current";
  writeDebugRow(storage, key, row(1));
  writeDebugRow(storage, key, { ...row(1, 600), question: "private" });
  assert.equal(readDebugRows(storage, key).length, 1);
  assert.equal(readDebugRows(storage, key)[0].audioDataMs, 600);
  const expiredKey = "sejong-voice-debug:/sejong-latency:expired";
  storage.setItem(expiredKey, JSON.stringify([{ ...row(2), capturedAt: now - DEBUG_TTL_MS - 1000 }]));
  storage.setItem("unrelated", "keep");
  pruneDebugStorage(storage, "/sejong-latency");
  assert.equal(storage.getItem(expiredKey), null);
  assert.equal(storage.getItem("unrelated"), "keep");
});

test("imports old measured reports but strips identifiers and rejects malformed rows", () => {
  const report = {
    format: "sejong-voice-debug-v1", exportedAt: now, webRevision: "9bf2a79", voiceRevision: "656bfa8",
    device: "PC Chrome", audio: "스피커", token: "secret", rows: [{ ...row(1), capturedAt: now - 3 * DEBUG_TTL_MS }],
  };
  const clean = parseDebugReport(report);
  assert.equal(clean.rows.length, 1);
  assert.equal("token" in clean, false);
  assert.throws(() => parseDebugReport({ ...report, rows: [{ ...row(1), id: "private-question" }] }));
});
