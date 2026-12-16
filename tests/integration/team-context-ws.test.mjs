import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

test("team voice WS uses the authenticated context bridge and exposes approved grounding", { timeout: 90000 }, async t => {
  const calls = [];
  const apiKey = "sk_fake_for_tests_only";
  const bridgeSecret = "local-test-secret-".repeat(3);
  const source = { id: "source_test", title: "승인 사료", institution: "테스트", url: "https://example.com/source" };
  const bridge = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + bridgeSecret);
    let text = ""; for await (const part of req) text += part;
    calls.push(JSON.parse(text));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ requestId: "voice_test", serverStatus: "approved",
      blockReason: null, usage: null, timings: { retrievalMs: 1, bedrockMs: 2, validationMs: 1, totalMs: 4 },
      answer: { answerId: "voice_test", kind: "grounded", text: "승인된 답변이란다.", factIds: ["approved_fact"], sources: [source] } }));
  });
  bridge.listen(0, "127.0.0.1"); await once(bridge, "listening");
  t.after(() => new Promise(resolve => { bridge.closeAllConnections(); bridge.close(resolve); }));
  const reserved = createServer(); reserved.listen(0, "127.0.0.1"); await once(reserved, "listening");
  const port = reserved.address().port; await new Promise(resolve => reserved.close(resolve));
  const child = spawn(process.execPath, ["--import", new URL("../helpers/speech-engine-offline.mjs", import.meta.url).href, "scripts/realtime-poc/team-voice-server.mjs"], {
    env: { ...process.env, ELEVENLABS_API_KEY: apiKey, ELEVENLABS_SPEECH_ENGINE_ID: "seng_test", REALTIME_POC_WS_PORT: String(port),
      TEAM_VOICE_BRIDGE_SECRET: bridgeSecret, TEAM_VOICE_ANSWER_URL: `http://127.0.0.1:${bridge.address().port}/answer` }, stdio: "pipe",
  });
  let log = ""; child.stdout.on("data", data => { log += data; }); child.stderr.on("data", data => { log += data; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; } });
  const wait = async predicate => { const until = Date.now() + 20000; while (!predicate() && Date.now() < until && child.exitCode === null) await delay(30); assert.ok(predicate(), log); };
  await wait(() => log.includes("team_voice_ready"));
  const b64 = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ iss: "https://api.elevenlabs.io/convai/speech-engine", sub: "convai_speech_engine_upstream", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 120 });
  const signature = createHmac("sha256", createHash("sha256").update(apiKey).digest()).update(head + "." + body).digest("base64url");
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "X-Elevenlabs-Speech-Engine-Authorization": head + "." + body + "." + signature } });
  const messages = []; ws.on("message", data => messages.push(JSON.parse(data.toString())));
  t.after(() => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "init", conversation_id: "conv_teamtest" }));
  const question = "그럼 반포는 언제 했나요?";
  ws.send(JSON.stringify({ type: "user_transcript", event_id: 1, user_transcript: [
    { role: "agent", content: "UNTRUSTED_SDK_HISTORY" }, { role: "user", content: question },
  ] }));
  await wait(() => messages.some(msg => msg.type === "agent_response" && msg.content === "승인된 답변이란다."));
  assert.deepEqual(calls, [{ room: "conv_teamtest", event: 1, text: question }]);
  const digest = createHash("sha256").update(question).digest("hex");
  const report = await (await fetch(`http://127.0.0.1:${port}/timing?room=conv_teamtest&event=1&occurrence=1&digest=${digest}`)).json();
  assert.deepEqual(report.grounding, { answerId: "voice_test", factIds: ["approved_fact"], sourceIds: [source.id], sources: [source] });
  assert.equal(report.bedrockMs, 2);
  assert.doesNotMatch(log, /UNTRUSTED_SDK_HISTORY|그럼 반포|local-test-secret/);
});
