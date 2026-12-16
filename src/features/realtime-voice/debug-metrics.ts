export type ServerTiming = {
  status: "approved" | "blocked" | "failed" | "cancelled";
  retrievalMs: number | null; bedrockMs: number | null; validationMs: number | null;
  totalMs: number | null; firstTextMs: number | null; finished: boolean;
};
export type DebugRow = {
  id: string; number: number; capturedAt: number;
  micToFinalMs: number | null; audioDataMs: number | null; speakingMs: number | null;
  speakerStartMs: null;
  client: "waiting" | "audio-detected" | "connection-error" | "ended";
  serverRead: "waiting" | "complete" | "unavailable";
  server: ServerTiming | null;
};
export const MAX_DEBUG_ROWS = 100;
export const DEBUG_TTL_MS = 24 * 60 * 60_000;
export const debugDevices = ["미지정", "PC Chrome", "iPhone Safari", "Android Chrome", "기타"] as const;
export const debugAudioModes = ["미지정", "스피커", "이어폰"] as const;
export type DebugReport = {
  format: "sejong-voice-debug-v1"; exportedAt: number;
  webRevision: string; voiceRevision: string; device: string; audio: string; rows: DebugRow[];
};
export const debugRevision = (v: unknown) => typeof v === "string" && /^[a-f0-9]{7,40}$/.test(v) ? v : "미확인";
const duration = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 3_600_000 ? v : null;

// Copy an allowlist: upstream reports, local storage and imported JSON may contain extra data.
export function sanitizeServerTiming(value: unknown): ServerTiming | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!["approved", "blocked", "failed", "cancelled"].includes(String(v.status)) || typeof v.finished !== "boolean") return null;
  return {
    status: v.status as ServerTiming["status"], finished: v.finished,
    retrievalMs: duration(v.retrievalMs), bedrockMs: duration(v.bedrockMs), validationMs: duration(v.validationMs),
    totalMs: duration(v.totalMs), firstTextMs: duration(v.firstTextMs),
  };
}

export function sanitizeDebugRows(value: unknown, now = Date.now(), allowExpired = false): DebugRow[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-MAX_DEBUG_ROWS).flatMap((v): DebugRow[] => {
    if (!v || typeof v !== "object" || !/^[a-f0-9]{64}$/.test(v.id) ||
        !Number.isSafeInteger(v.number) || v.number < 1 || !Number.isFinite(v.capturedAt) ||
        v.capturedAt <= 0 || v.capturedAt > now + 60_000 || (!allowExpired && now - v.capturedAt > DEBUG_TTL_MS) ||
        !["waiting", "audio-detected", "connection-error", "ended"].includes(v.client) ||
        !["waiting", "complete", "unavailable"].includes(v.serverRead)) return [];
    return [{
      id: v.id, number: v.number, capturedAt: v.capturedAt,
      micToFinalMs: duration(v.micToFinalMs), audioDataMs: duration(v.audioDataMs), speakingMs: duration(v.speakingMs),
      speakerStartMs: null, client: v.client, serverRead: v.serverRead, server: sanitizeServerTiming(v.server),
    }];
  });
}

export function summarizeDebugRows(rows: DebugRow[]) {
  const completed = rows.filter(row => row.server?.finished && row.server.status === "approved");
  const times = completed.flatMap(row => row.audioDataMs === null ? [] : [row.audioDataMs]).sort((a, b) => a - b);
  const percentile = (p: number) => times.length ? times[Math.max(0, Math.ceil(times.length * p) - 1)] : null;
  return {
    total: rows.length, approved: completed.length,
    failed: rows.filter(row => row.server?.finished && row.server.status === "failed").length,
    blocked: rows.filter(row => row.server?.finished && row.server.status === "blocked").length,
    cancelled: rows.filter(row => row.server?.finished && row.server.status === "cancelled").length,
    unconfirmed: rows.filter(row => !row.server?.finished).length,
    audioMeasured: times.length, p50: percentile(0.5), p90: percentile(0.9),
  };
}

export function parseDebugReport(value: unknown): DebugReport {
  if (!value || typeof value !== "object") throw new Error("측정 JSON 형식을 확인해 주세요.");
  const v = value as Record<string, unknown>;
  if (v.format !== "sejong-voice-debug-v1" || !Array.isArray(v.rows) || v.rows.length > MAX_DEBUG_ROWS ||
      !debugDevices.includes(v.device as typeof debugDevices[number]) || !debugAudioModes.includes(v.audio as typeof debugAudioModes[number]) ||
      typeof v.exportedAt !== "number" || !Number.isFinite(v.exportedAt)) throw new Error("측정 JSON 형식을 확인해 주세요.");
  const rows = sanitizeDebugRows(v.rows, Date.now(), true);
  if (rows.length !== v.rows.length) throw new Error("유효하지 않은 측정값이 있어 가져오지 않았습니다.");
  return {
    format: "sejong-voice-debug-v1", exportedAt: v.exportedAt,
    webRevision: debugRevision(v.webRevision), voiceRevision: debugRevision(v.voiceRevision),
    device: v.device as string, audio: v.audio as string, rows,
  };
}

export async function debugDigest(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function debugStorageKey(sessionId: string, generation: string, basePath: string): Promise<string> {
  return "sejong-voice-debug:" + basePath + ":" + await debugDigest(sessionId + ":" + generation);
}

export function readDebugRows(storage: Pick<Storage, "getItem">, key: string): DebugRow[] {
  return sanitizeDebugRows(JSON.parse(storage.getItem(key) || "[]"));
}

export function writeDebugRow(storage: Pick<Storage, "getItem" | "setItem">, key: string, row: DebugRow) {
  const rows = readDebugRows(storage, key).filter(item => item.id !== row.id);
  rows.push(row);
  rows.sort((a, b) => a.capturedAt - b.capturedAt || a.number - b.number);
  storage.setItem(key, JSON.stringify(sanitizeDebugRows(rows)));
}

export function pruneDebugStorage(storage: Storage, basePath: string) {
  const prefix = "sejong-voice-debug:" + basePath + ":";
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(key => key?.startsWith(prefix));
  for (const key of keys) {
    if (!key) continue;
    try {
      const rows = readDebugRows(storage, key);
      if (rows.length) storage.setItem(key, JSON.stringify(rows));
      else storage.removeItem(key);
    } catch { storage.removeItem(key); }
  }
}
