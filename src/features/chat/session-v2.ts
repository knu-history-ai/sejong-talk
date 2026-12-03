import type { CreateSessionResponse } from "../../contracts";
import { appPath, appStorageKey, APP_SESSION_CHANGE_KEY, PREVIEW_START_VERSION, PREVIEW_START_VERSION_HEADER } from "../../lib/app-scope";
import { browserUuid } from "../../lib/browser-uuid";

export const previewSessions = appPath("/") !== "/";
export type SessionBinding = { sessionId: string; generation: string };
type StartedSession = CreateSessionResponse & SessionBinding;
type PreparedStart = { status: "prepared"; sessionId: string } | StartedSession;
type BrowserStatus = { status: "current"; generation: string; session: CreateSessionResponse | null };
type PendingStart = { id: string; generation: string; writtenAt: number; previousSessionId?: string };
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

// The target and click boundary live in IndexedDB. This tab only remembers which confirmed action to resume.
const deletionKey = appStorageKey("unfinished-archive-delete");

export function readDeletionPointer(): string | null {
  const entry = window.history.state?.[deletionKey];
  if (typeof entry === "string") return entry;
  try { return window.sessionStorage.getItem(deletionKey); } catch { return null; }
}

export function storeDeletionPointer(id: string, finished = false) {
  try {
    if (!finished) window.sessionStorage.setItem(deletionKey, id);
    else if (window.sessionStorage.getItem(deletionKey) === id) window.sessionStorage.removeItem(deletionKey);
  } catch { /* The navigation entry can still retain the action. */ }
  try {
    const state = { ...window.history.state };
    if (!finished) state[deletionKey] = id;
    else if (state[deletionKey] === id) delete state[deletionKey];
    else return;
    window.history.replaceState(state, "");
  } catch { /* Session storage can still retain the action. */ }
}

export function notifyPreview(kind: "archive" | "session" | "turn") {
  try { window.localStorage.setItem(kind === "session" ? APP_SESSION_CHANGE_KEY : archiveChangeKey, `${kind}:${browserUuid()}`); }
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
  return callSession<BrowserStatus>("/api/sessions/browser", { signal: AbortSignal.timeout(5000) }).then(status => {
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

function asPending(value: unknown): PendingStart | null {
  if (!value || typeof value !== "object" || !("id" in value) || !("generation" in value) ||
      typeof value.id !== "string" || typeof value.generation !== "string") return null;
  const writtenAt = "writtenAt" in value && typeof value.writtenAt === "number" ? value.writtenAt : 0;
  const previousSessionId = "previousSessionId" in value && typeof value.previousSessionId === "string"
    ? value.previousSessionId : undefined;
  return { id: value.id, generation: value.generation, writtenAt, previousSessionId };
}

function readStoredPending(): PendingStart | null {
  try { return asPending(JSON.parse(window.sessionStorage.getItem(pendingKey) ?? "null")); }
  catch { return null; }
}

function readHistoryPending(): PendingStart | null {
  return asPending(window.history.state?.[pendingKey]);
}

function readPending(): PendingStart | null {
  const storage = readStoredPending();
  const history = readHistoryPending();
  return storage && (!history || storage.writtenAt >= history.writtenAt) ? storage : history;
}

function updatePending(attempt: PendingStart | null, expectedId?: string): boolean {
  let stored = false;
  try {
    if (!expectedId || readStoredPending()?.id === expectedId) {
      if (attempt) window.sessionStorage.setItem(pendingKey, JSON.stringify(attempt));
      else window.sessionStorage.removeItem(pendingKey);
      stored = readStoredPending()?.id === attempt?.id;
    }
  } catch { /* History can still preserve a reload of this entry. */ }
  try {
    if (!expectedId || readHistoryPending()?.id === expectedId) {
      const state = { ...window.history.state };
      if (attempt) state[pendingKey] = attempt;
      else delete state[pendingKey];
      window.history.replaceState(state, "");
      stored ||= readHistoryPending()?.id === attempt?.id;
    }
  } catch { /* This tab's session storage can still preserve the attempt. */ }
  return stored;
}

export function createPreviewStarter() {
  let pending: PendingStart | null = null;
  let entry = 0;
  let lastObserved: BrowserStatus | undefined;
  let observation = 0;

  async function observe(load = readPreviewSession): Promise<BrowserStatus> {
    const atRequest = ++observation;
    try {
      const current = await load();
      if (observation === atRequest) lastObserved = current;
      return current;
    } catch (error) {
      if (observation === atRequest && isPreviewSessionExpired(error)) lastObserved = undefined;
      throw error;
    }
  }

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

  async function begin(
    entryAtStart: number,
    { expected, signal }: { expected?: SessionBinding; signal?: AbortSignal } = {},
  ) {
    assertEntry(entryAtStart);
    signal?.throwIfAborted();
    const knownAtClick = lastObserved;
    const observed = await observe(prepareBrowser);
    assertEntry(entryAtStart);
    signal?.throwIfAborted();
    // A response received after the click cannot authorize replacing a session first seen in that response.
    if (!pending && !expected && !knownAtClick && observed.session) {
      throw new Error("다른 화면의 대화를 확인했어요. 새 대화를 시작하려면 한 번 더 눌러 주세요.");
    }
    // Rechecking an empty browser cannot displace a newer conversation. An active browser
    // must still match the session the tab knew when the user clicked.
    const basis = observed.session ? knownAtClick ?? observed : observed;
    const attempt = pending ?? {
      id: browserUuid(), generation: expected?.generation ?? basis.generation,
      previousSessionId: expected?.sessionId ?? basis.session?.sessionId,
      writtenAt: Math.max(Date.now(), (readPending()?.writtenAt ?? 0) + 1),
    };
    if (!updatePending(attempt)) {
      throw new Error("새 대화 시작 정보를 저장하지 못했어요. 브라우저 저장 공간을 확인해 주세요.");
    }
    pending = attempt;
    return attempt;
  }

  async function send(entryAtStart: number, attempt: PendingStart, path: string, signal?: AbortSignal, sessionId?: string) {
    assertEntry(entryAtStart);
    signal?.throwIfAborted();
    if (pending !== attempt) throw new Error("이 화면에서 새 대화를 다시 시작해 주세요.");
    try {
      return await callSession<PreparedStart>(path, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "X-Sejong-Start-Id": attempt.id,
          "X-Sejong-Generation": attempt.generation,
          [PREVIEW_START_VERSION_HEADER]: PREVIEW_START_VERSION,
          ...(sessionId ? { "X-Sejong-Session-Id": sessionId } : {}),
        },
        body: JSON.stringify({ characterId: "sejong" }),
      });
    } catch (error) {
      if (error instanceof SessionApiError && [400, 401, 409].includes(error.status) && entry === entryAtStart) settle(entryAtStart);
      throw error;
    }
  }

  async function prepare(entryAtStart: number, attempt: PendingStart, signal?: AbortSignal) {
    const prepared = await send(entryAtStart, attempt, "/api/sessions/prepare", signal);
    assertEntry(entryAtStart);
    signal?.throwIfAborted();
    if (typeof prepared?.sessionId !== "string" ||
        (prepared.status !== "prepared" &&
          (!isSession(prepared) || !("generation" in prepared) || typeof prepared.generation !== "string"))) {
      throw new Error("대화 준비 응답을 확인하지 못했어요. 다시 시도해 주세요.");
    }
    return prepared;
  }

  async function commit(entryAtStart: number, attempt: PendingStart, sessionId: string, signal?: AbortSignal): Promise<StartedSession> {
    let result: PreparedStart;
    try {
      result = await send(entryAtStart, attempt, "/api/sessions", signal, sessionId);
    } catch (error) {
      if (signal?.aborted || pending !== attempt) throw error;
      // A lost commit response can be checked without issuing another session replacement.
      const recovered = await prepare(entryAtStart, attempt, signal).catch(() => { throw error; });
      if (recovered.status !== "created") throw error;
      result = recovered;
    }
    assertEntry(entryAtStart);
    signal?.throwIfAborted();
    if (!isSession(result) || !("generation" in result) || typeof result.generation !== "string" || result.sessionId !== sessionId) {
      throw new Error("대화 시작 응답을 확인하지 못했어요. 다시 시도해 주세요.");
    }
    return result;
  }

  async function confirm(entryAtStart: number, attempt: PendingStart, result: StartedSession, signal?: AbortSignal) {
    const current = await observe().catch(async error => {
      if (isPreviewSessionExpired(error)) throw error;
      const receipt = await prepare(entryAtStart, attempt, signal);
      return receipt.status === "created"
        ? { status: "current" as const, generation: receipt.generation, session: receipt } : null;
    });
    assertEntry(entryAtStart);
    signal?.throwIfAborted();
    if (!current || current.generation !== result.generation || current.session?.sessionId !== result.sessionId) {
      settle(entryAtStart);
      throw new Error("다른 화면에서 대화가 변경되었어요. 새 대화를 다시 시작해 주세요.");
    }
    // An in-flight status read can only replace this with a newer observation.
    if (!lastObserved || lastObserved.generation === attempt.generation) lastObserved = current;
  }

  async function start(entryAtStart: number, { signal }: { signal?: AbortSignal } = {}) {
    const attempt = await begin(entryAtStart, { signal });
    const planned = await prepare(entryAtStart, attempt, signal);
    const result = planned.status === "created" ? planned : await commit(entryAtStart, attempt, planned.sessionId, signal);
    await confirm(entryAtStart, attempt, result, signal);
    settle(entryAtStart);
    return result;
  }

  return { start, begin, prepare, commit, confirm, observe, restore, move, capture: () => entry, assertEntry, settle };
}

export async function deletePreviewSession(
  binding: SessionBinding, { verifyBeforeDelete = false }: { verifyBeforeDelete?: boolean } = {},
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("대화 삭제 상태를 확인하지 못했어요.")), 5000);
  const stopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  const read = async () => {
    const state = await callSession<BrowserStatus>("/api/sessions/browser", { signal: controller.signal });
    if (state?.status !== "current" || typeof state.generation !== "string" ||
        !(state.session === null || isSession(state.session))) {
      throw new Error("대화 상태를 확인하지 못했어요. 다시 시도해 주세요.");
    }
    return state;
  };
  let checking: Promise<BrowserStatus> | undefined;
  let checks = 0;
  const current = () => {
    if (!checking && checks >= 3) return Promise.reject(new Error("대화 상태를 확인하지 못했어요."));
    if (!checking) checks += 1;
    checking ??= (async () => {
      try { return await read(); }
      catch (error) {
        if (!isPreviewSessionExpired(error)) throw error;
        // A missing cookie is not proof of deletion. Restore only the existing identity.
        const bootstrapId = await browserBootstrapId(false);
        controller.signal.throwIfAborted();
        await callSession("/api/sessions/browser", {
          method: "POST", signal: controller.signal,
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ bootstrapId }),
        });
        return read();
      }
    })().finally(() => { checking = undefined; });
    return checking;
  };
  const isTarget = (state: BrowserStatus) =>
    state.generation === binding.generation && state.session?.sessionId === binding.sessionId;
  const remove = () => callSession("/api/sessions/current", {
    method: "DELETE", headers: sessionHeaders(binding), signal: controller.signal,
  });
  const attempt = async () => {
    try { await remove(); }
    catch (error) {
      controller.signal.throwIfAborted();
      if (error instanceof SessionApiError && error.status === 409) return;
      if (isPreviewSessionExpired(error)) {
        if (!isTarget(await current())) return;
        try { await remove(); }
        catch (retryError) {
          controller.signal.throwIfAborted();
          if (retryError instanceof SessionApiError && retryError.status === 409) return;
          try { if (!isTarget(await current())) return; } catch { /* Keep the original failure and receipt. */ }
          throw retryError;
        }
        return;
      }
      // A failed response can follow a successful server-side delete.
      try { if (!isTarget(await current())) return; } catch { /* Keep the original failure and receipt. */ }
      throw error;
    }
  };
  const observe = async () => {
    // Fast deletes need no extra status request. Check only a delayed response,
    // with a bounded number of reads while retaining the original target.
    for (const delay of [250, 500, 1000]) {
      await new Promise<void>(resolve => setTimeout(resolve, delay));
      controller.signal.throwIfAborted();
      try { if (!isTarget(await current())) return; } catch { /* The receipt remains pending while status is unknown. */ }
    }
    return stopped;
  };
  try {
    // A retry checks the original binding first, so a lost reply does not resend a completed delete.
    if (verifyBeforeDelete && !isTarget(await Promise.race([current(), stopped]))) return;
    await Promise.race([attempt(), observe(), stopped]);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
