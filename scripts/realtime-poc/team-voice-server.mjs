// Team-only Speech Engine upstream. Only /ws is exposed by the web preview.
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { WebSocketServer } from "ws";
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import { createContextAnswer } from "./context-answer.mjs";
import { hasUserText, relayAnswer } from "./answer-relay.mjs";

const answerUrl = process.env.TEAM_VOICE_ANSWER_URL;
const bridgeSecret = process.env.TEAM_VOICE_BRIDGE_SECRET;
if (!answerUrl || !bridgeSecret || bridgeSecret.length < 32) throw new Error("TEAM_VOICE_ANSWER_URL and TEAM_VOICE_BRIDGE_SECRET (32+ characters) are required");
const client = new ElevenLabsClient({ apiKey: process.env.ELEVENLABS_API_KEY });
const engine = await client.speechEngine.get(process.env.ELEVENLABS_SPEECH_ENGINE_ID);
const turns = new Map();
const windowMs = 15 * 60_000;
const keyOf = (room, event) => room + "/" + event;
const digestOf = text => createHash("sha256").update(text.trim().normalize("NFC")).digest("hex");
const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
function prune() {
  const expired = Date.now() - windowMs;
  for (const [key, row] of turns) if (row.at < expired) turns.delete(key);
}
const http = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/healthz") { res.writeHead(200).end("ready"); return; }
  if (req.method !== "GET" || url.pathname !== "/timing") { res.writeHead(404).end(); return; }
  prune();
  const room = url.searchParams.get("room"), digest = url.searchParams.get("digest");
  const exact = turns.get(keyOf(room, url.searchParams.get("event")));
  // Some SDK events use distinct sequence spaces. Only accept an unambiguous text match within this room.
  const matches = [...turns.values()].filter(row => row.room === room && row.digest === digest);
  const ordered = matches[Number(url.searchParams.get("occurrence")) - 1];
  const match = !exact || exact === ordered ? ordered : null;
  if (!match?.report) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(match.report));
});
http.on("upgrade", async (req, socket, head) => {
  socket.on("error", () => {});
  if (req.url?.split("?")[0] !== "/ws" || !await engine.verifyRequest(req).catch(() => false)) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => {
    let eventId;
    // The verified SDK handles auth, cancellation, deduplication and streaming. Its callback omits the wire event ID.
    ws.on("message", raw => {
      try { const msg = JSON.parse(raw.toString()); if (msg.type === "user_transcript") eventId = msg.event_id; } catch { /* SDK handles invalid payloads */ }
    });
    const session = engine.createSession(ws);
    session.on("error", () => console.warn("team_voice_protocol_error"));
    session.on("user_transcript", (transcript, signal) => {
      if (!hasUserText(transcript)) { void session.sendResponse("").catch(() => {}); return; }
      const started = performance.now();
      const room = session.conversationId;
      const row = { room, at: Date.now(), digest: digestOf(transcript.at(-1).content), report: null };
      if (room && Number.isSafeInteger(eventId)) {
        prune();
        if (turns.size >= 2500) turns.delete(turns.keys().next().value);
        turns.set(keyOf(room, eventId), row);
      }
      const answer = createContextAnswer({
        url: answerUrl, secret: bridgeSecret, room, event: eventId,
        onResult(result) {
          row.report = { requestId: result.requestId, status: result.serverStatus, ...result.timings, firstTextMs: null, finished: false };
          if (result.serverStatus === "approved" && result.answer?.kind === "grounded") {
            row.report.grounding = { answerId: result.answer.answerId, factIds: result.answer.factIds,
              sourceIds: result.answer.sources.map(source => source.id), sources: result.answer.sources };
          }
          console.info(JSON.stringify({ event: "bedrock_publication", requestId: result.requestId,
            status: result.serverStatus, reason: result.blockReason, timings: result.timings, usage: result.usage }));
        },
      });
      async function* pieces() {
        try {
          for await (const piece of relayAnswer({ transcript, signal, answer })) {
            if (row.report && row.report.firstTextMs === null) row.report.firstTextMs = Math.round((performance.now() - started) * 100) / 100;
            yield piece;
          }
        } finally { if (row.report) row.report.finished = true; }
      }
      void session.sendResponse(pieces()).catch(() => {});
    });
  });
});
http.listen(Number(process.env.REALTIME_POC_WS_PORT || 3001), "0.0.0.0", () => console.info("team_voice_ready"));
