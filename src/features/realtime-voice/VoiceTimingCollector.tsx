"use client";

import { useEffect, useRef } from "react";
import { appPath } from "../../lib/app-scope";
import { sessionHeaders, type SessionBinding } from "../chat/session-v2";
import { debugDigest, debugStorageKey, pruneDebugStorage, sanitizeServerTiming, writeDebugRow, type DebugRow } from "./debug-metrics";
import type { MeasuredVoiceTurn } from "./turn-timing";
import type { VoicePhase } from "./voice-state";

type Job = { row: DebugRow; controller: AbortController };
type Scope = { controller: AbortController; jobs: Map<string, Job>; storageKey: Promise<string> };

export function VoiceTimingCollector({ room, turn, binding, phase }: {
  room: string | null; turn?: MeasuredVoiceTurn; binding?: SessionBinding | null; phase: VoicePhase;
}) {
  const scope = useRef<Scope | null>(null);
  const sessionId = binding?.sessionId, generation = binding?.generation;
  useEffect(() => {
    if (!room || !sessionId || !generation) return;
    try { pruneDebugStorage(localStorage, appPath("")); } catch { /* Measurement must not block voice. */ }
    const current: Scope = {
      controller: new AbortController(), jobs: new Map(),
      storageKey: debugStorageKey(sessionId, generation, appPath("")),
    };
    scope.current = current;
    return () => {
      current.controller.abort();
      for (const job of current.jobs.values()) job.controller.abort();
      if (scope.current === current) scope.current = null;
    };
  }, [room, sessionId, generation]);

  useEffect(() => {
    const current = scope.current;
    if (!current || !room || !turn || !sessionId || !generation) return;
    const headers = sessionHeaders({ sessionId, generation });
    const eventKey = `${turn.eventId}:${turn.occurrence}`;
    const save = async (job: Job) => {
      try {
        const key = await current.storageKey;
        if (!current.controller.signal.aborted) writeDebugRow(localStorage, key, job.row);
      } catch { /* Storage failure must not interrupt a voice conversation. */ }
    };
    const update = (job: Job) => {
      job.row.micToFinalMs = turn.micToFinalMs;
      job.row.audioDataMs = turn.audioDataMs;
      job.row.speakingMs = turn.speakingMs;
      job.row.client = phase === "error" ? "connection-error" : turn.audioDataMs !== null ? "audio-detected"
        : ["ending", "ended"].includes(phase) ? "ended" : "waiting";
      void save(job);
    };
    const existing = current.jobs.get(eventKey);
    if (existing) { update(existing); return; }

    // Keep the question only in this effect long enough to compute the existing server lookup digest.
    // Persist neither that digest, provider room, session credentials, nor question/answer text.
    const job: Job = {
      controller: new AbortController(), row: {
        id: "", number: turn.number, capturedAt: Date.now(), micToFinalMs: turn.micToFinalMs,
        audioDataMs: turn.audioDataMs, speakingMs: turn.speakingMs, speakerStartMs: null,
        client: "waiting", serverRead: "waiting", server: null,
      },
    };
    current.jobs.set(eventKey, job);
    update(job);
    const signal = AbortSignal.any([current.controller.signal, job.controller.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    void (async () => {
      job.row.id = await debugDigest(room + ":" + eventKey);
      await save(job);
      const digest = await debugDigest(turn.question);
      const path = appPath("/api/realtime-poc/timing") + "?" + new URLSearchParams({
        room, event: String(turn.eventId), occurrence: String(turn.occurrence), digest,
      });
      const deadline = performance.now() + 60_000;
      const read = async () => {
        if (signal.aborted) return;
        try {
          const response = await fetch(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), headers, cache: "no-store" });
          if (signal.aborted) return;
          if (response.ok && response.status === 200) {
            const report = sanitizeServerTiming(await response.json());
            if (signal.aborted) return;
            if (report) {
              job.row.server = report;
              job.row.serverRead = report.finished ? "complete" : "waiting";
              await save(job);
              if (report.finished) return;
            }
          } else if ([400, 401, 403, 404].includes(response.status)) {
            job.row.serverRead = "unavailable"; await save(job); return;
          }
        } catch { if (signal.aborted) return; }
        if (performance.now() < deadline) timer = setTimeout(() => void read(), 800);
        else { job.row.serverRead = "unavailable"; await save(job); }
      };
      await read();
    })().catch(() => { job.row.serverRead = "unavailable"; void save(job); });
    if (current.jobs.size > 100) {
      const oldestKey = current.jobs.keys().next().value;
      if (oldestKey !== undefined) { current.jobs.get(oldestKey)?.controller.abort(); current.jobs.delete(oldestKey); }
    }
  }, [room, turn, phase, sessionId, generation]);
  return null;
}
