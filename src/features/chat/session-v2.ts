import type { CreateSessionResponse } from "../../contracts";
import { appPath, appStorageKey, APP_SESSION_CHANGE_KEY, PREVIEW_START_VERSION, PREVIEW_START_VERSION_HEADER } from "../../lib/app-scope";
import { browserUuid } from "../../lib/browser-uuid";

export const previewSessions = appPath("/") !== "/";
export type SessionBinding = { sessionId: string; generation: string };
type StartedSession = CreateSessionResponse & SessionBinding;
type BrowserStatus = { status: "current"; generation: string; session: CreateSessionResponse | null };
type PendingStart = { id: string; generation: string };
const pendingKey = appStorageKey("sejong-pending-preview-start");
export const archiveChangeKey = appStorageKey("sejong-archive-change");
export const previewChannel = appStorageKey("sejong-lifecycle");

class SessionApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: unknown) { super(message); }
}

export function isPreviewUpdateRequired(error: unknown): error is SessionApiError {
  return error instanceof SessionApiError && error.status === 409 && error.code === "CLIENT_UPDATE_REQUIRED";
}

export function isPreviewSessionExpired(error: unknown): boolean {
  return error instanceof SessionApiError && error.status === 401;
}

export function sessionHeaders(binding?: SessionBinding | null): Record<string, string> {
  return binding ? { "X-Sejong-Session-Id": binding.sessionId, "X-Sejong-Generation": binding.generation } : {};
}

export function notifyPreview(kind: "archive" | "session") {
  try { window.localStorage.setItem(kind === "archive" ? archiveChangeKey : APP_SESSION_CHANGE_KEY, browserUuid()); }
  catch { /* Tab notifications can also use BroadcastChannel. */ }
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(previewChannel);
    try { channel.postMessage(kind); } finally { channel.close(); }
  } catch { /* The server and archive transactions still enforce current generations. */ }
}

function openBrowserIdentity(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(appStorageKey("sejong-browser-identity"), 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("identity"); };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("다른 세종톡 탭을 새로고침한 뒤 다시 시작해 주세요."));
  });
}

async function browserBootstrapId(create: boolean): Promise<string> {
  const db = await openBrowserIdentity();
  try {
    return await new Promise((resolve, reject) => {
      // A single read/write transaction makes simultaneous first tabs use the same bootstrap.
      const transaction = db.transaction("identity", create ? "readwrite" : "readonly");
      const store = transaction.objectStore("identity");
      const request = store.get("bootstrap");
      let id: string | undefined;
      request.onsuccess = () => {
        if (typeof request.result === "string" && /^[a-f0-9]{64}$/.test(request.result)) {
          id = request.result;
          return;
        }
        if (!create) return;
        id = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
        store.put(id, "bootstrap");
      };
      transaction.oncomplete = () => id ? resolve(id) : reject(new Error("기존 브라우저 인증을 복구하지 못했어요."));
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

async function callSession<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(appPath(path), { credentials: "same-origin", cache: "no-store", ...init });
  const data = await response.json();
  if (!response.ok) {
    throw new SessionApiError(
      typeof data?.message === "string" ? data.message : "대화 상태를 확인하지 못했어요.", response.status, data?.code,
    );
  }
  return data;
}

export function readPreviewSession(): Promise<BrowserStatus> {
  return callSession<BrowserStatus>("/api/sessions/browser").then(status => {
    if (status?.status !== "current" || typeof status.generation !== "string" ||
        !(status.session === null || isSession(status.session))) {
      throw new Error("대화 상태를 확인하지 못했어요. 다시 시도해 주세요.");
    }
    return status;
  });
}

function isSession(value: unknown): value is CreateSessionResponse {
  if (!value || typeof value !== "object") return false;
  const session = value as CreateSessionResponse;
  return session.status === "created" && typeof session.sessionId === "string" && typeof session.intro === "string" &&
    Array.isArray(session.suggestedQuestions) && session.suggestedQuestions.every(question => typeof question === "string");
}

async function prepareBrowser(create = true): Promise<BrowserStatus> {
  try {
    return await readPreviewSession();
  } catch (error) {
    if (!(error instanceof SessionApiError) || error.status !== 401) throw error;
  }
  let bootstrapId: string;
  try { bootstrapId = await browserBootstrapId(create); }
  catch { throw new Error("브라우저 저장 공간을 사용할 수 없어요. 설정을 확인한 뒤 다시 시작해 주세요."); }
  await callSession("/api/sessions/browser", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bootstrapId }),
  });
  return readPreviewSession();
}

function readPending(): PendingStart | null {
  const value = window.history.state?.[pendingKey];
  return typeof value?.id === "string" && typeof value?.generation === "string" ? value : null;
}

function updatePending(attempt: PendingStart | null, expectedId?: string) {
  try {
    if (expectedId && readPending()?.id !== expectedId) return;
    const state = { ...window.history.state };
    if (attempt) state[pendingKey] = attempt;
    else delete state[pendingKey];
    window.history.replaceState(state, "");
  } catch { /* The current document can still use its in-memory attempt. */ }
}

export function createPreviewStarter() {
  let pending: PendingStart | null = null;
  let entry = 0;

  function restore() {
    const navigation = window.performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (navigation?.type === "reload") pending = readPending();
    else if (readPending()) updatePending(null);
  }

  function move() {
    entry += 1;
    pending = null;
  }

  function assertEntry(expected: number) {
    if (entry !== expected) throw new Error("이 화면에서 새 대화를 다시 시작해 주세요.");
  }

  function settle(entryAtStart: number) {
    assertEntry(entryAtStart);
    if (pending) updatePending(null, pending.id);
    pending = null;
  }

  async function start(entryAtStart: number, {
    expected, notification = () => 0, signal, awaitArchive = false,
  }: { expected?: string; notification?: () => number; signal?: AbortSignal; awaitArchive?: boolean } = {}): Promise<StartedSession> {
    assertEntry(entryAtStart);
    signal?.throwIfAborted();
    const observed = await prepareBrowser();
    const retry = pending && (observed.session !== null || observed.generation === pending.generation) ? pending : null;
    // Only a deliberate Start may replace a session. A retry follows its original generation.
    const attempt = retry ?? { id: browserUuid(), generation: expected ?? observed.generation };
    assertEntry(entryAtStart);
    signal?.throwIfAborted();
    pending = attempt;
    updatePending(attempt);
    let result: StartedSession;
    try {
      result = await callSession("/api/sessions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sejong-Start-Id": attempt.id,
          "X-Sejong-Generation": attempt.generation,
          [PREVIEW_START_VERSION_HEADER]: PREVIEW_START_VERSION,
        },
        body: JSON.stringify({ characterId: "sejong" }),
      });
    } catch (error) {
      if (!(error instanceof SessionApiError) || ![400, 401, 409].includes(error.status)) throw error;
      if (entry === entryAtStart) settle(entryAtStart);
      throw error;
    }
    // Recheck after receipt, so an older response cannot publish a newer tab's generation.
    if (!isSession(result) || typeof result.generation !== "string") {
      throw new Error("대화 시작 응답을 확인하지 못했어요. 다시 시도해 주세요.");
    }
    for (let check = 0; check < 3; check++) {
      const before = notification();
      const latest = await readPreviewSession();
      assertEntry(entryAtStart);
      if (latest.generation !== result.generation || latest.session?.sessionId !== result.sessionId) {
        settle(entryAtStart);
        break;
      }
      if (notification() === before) {
        if (!awaitArchive) settle(entryAtStart);
        return result;
      }
    }
    throw new Error("다른 탭에서 대화가 바뀌었어요. 이 탭에서 시작하려면 다시 눌러 주세요.");
  }

  return { start, restore, move, capture: () => entry, assertEntry, settle };
}

export async function deletePreviewSession(binding: SessionBinding): Promise<void> {
  const remove = () => callSession("/api/sessions/current", { method: "DELETE", headers: sessionHeaders(binding) });
  try {
    await remove();
  } catch (error) {
    if (error instanceof SessionApiError && error.status === 409) return;
    if (!isPreviewSessionExpired(error)) throw error;
    // A missing cookie does not prove the old session is gone. Restore browser identity
    // and let the server compare the original target again.
    await prepareBrowser(false);
    try { await remove(); }
    catch (retryError) {
      if (!(retryError instanceof SessionApiError) || retryError.status !== 409) throw retryError;
    }
  }
}
