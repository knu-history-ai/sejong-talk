import "server-only";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Answer, ErrorCode, SessionStartAttempt } from "../../contracts/index.ts";

export const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const ABSOLUTE_TIMEOUT_MS = 4 * 60 * 60 * 1000;
// Initial single-process trial: increase only after measuring memory and latency.
export const MAX_ACTIVE_SESSIONS = 5;
export const MAX_COMPLETED_TURNS = 30;
export const MAX_RECENT_TURNS = 10;
const MAX_RETIRED_TOKENS = 1000;
const MAX_START_ATTEMPTS = 1000;
const MAX_BROWSERS = 1000;
const BROWSER_RETENTION_MS = 24 * 60 * 60 * 1000;
const SESSION_ERROR = Symbol.for("sejong.session.error");
const ERROR_STATUS = { INVALID_INPUT: 400, SESSION_EXPIRED: 401, FORBIDDEN: 403,
  REQUEST_CONFLICT: 409, CLIENT_UPDATE_REQUIRED: 409, LIMIT_EXCEEDED: 429, UNAVAILABLE: 503 } as const;

export class SessionError extends Error {
  readonly [SESSION_ERROR] = true;
  readonly code: ErrorCode;
  readonly httpStatus: number;

  constructor(code: ErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = "SessionError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/** The process-global store may retain an older module instance after hot reload. */
export function isSessionError(error: unknown): error is SessionError {
  if (!(error instanceof Error) || !(SESSION_ERROR in error) || error[SESSION_ERROR] !== true ||
      !("code" in error) || typeof error.code !== "string" || !("httpStatus" in error)) return false;
  return Object.hasOwn(ERROR_STATUS, error.code) &&
    ERROR_STATUS[error.code as keyof typeof ERROR_STATUS] === error.httpStatus;
}

export interface SessionSnapshot {
  sessionId: string;
  characterId: "sejong";
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
}
export interface CompletedTurn {
  userText: string;
  answer: Answer;
}
export interface SessionHandle {
  /** Recheck after every asynchronous operation, immediately before committing a result. */
  assertActive(): SessionSnapshot;
  readonly signal: AbortSignal;
  getRecentTurns(limit?: number): CompletedTurn[];
  getAnswer(answerId: string): Answer | undefined;
  /** Only call with an answer already approved by the answer-validation pipeline. */
  appendApprovedTurn(turn: CompletedTurn): void;
}
interface Entry {
  sessionId: string;
  characterId: "sejong";
  createdAt: number;
  lastActivityAt: number;
  controller: AbortController;
  turns: CompletedTurn[];
  timer?: ReturnType<typeof setTimeout>;
}
interface BrowserEntry {
  generation: string;
  expiresAt: number;
  sessionKey?: string;
}
interface BrowserStart {
  expected: string;
  sessionId: string;
  expiresAt: number;
  committed?: { generation: string; session: SessionSnapshot };
}
interface Options {
  now?: () => number;
  idleTimeoutMs?: number;
  absoluteTimeoutMs?: number;
  maxSessions?: number;
}

export class SessionStore {
  private readonly sessions = new Map<string, Entry>();
  // Keep token hashes only. Scoped deletion leaves an inert cookie that can start once.
  private readonly retired = new Map<string, { expiresAt: number; canStartAgain: boolean }>();
  private readonly startSecret = randomBytes(32);
  private readonly browserSecret = randomBytes(32);
  private readonly browserEpoch = randomUUID();
  private browserSequence = BigInt(0);
  private readonly browsers = new Map<string, BrowserEntry>();
  private readonly browserStarts = new Map<string, BrowserStart>();
  private readonly starts = new Map<string, {
    originalKey: string | undefined; issuedKey: string; proofHash: string; expiresAt: number;
  }>();
  private readonly now: () => number;
  private readonly idleTimeoutMs: number;
  private readonly absoluteTimeoutMs: number;
  private readonly maxSessions: number;

  constructor(options: Options = {}) {
    this.now = options.now ?? Date.now;
    this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
    this.absoluteTimeoutMs = options.absoluteTimeoutMs ?? ABSOLUTE_TIMEOUT_MS;
    this.maxSessions = options.maxSessions ?? MAX_ACTIVE_SESSIONS;
    for (const value of [this.idleTimeoutMs, this.absoluteTimeoutMs, this.maxSessions]) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid session limits");
    }
  }

  private key(token: string | undefined): string | undefined {
    // A public session UUID is deliberately not a valid bearer token.
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    return createHash("sha256").update(token).digest("hex");
  }

  private expiresAt(entry: Entry): number {
    return Math.min(
      entry.lastActivityAt + this.idleTimeoutMs,
      entry.createdAt + this.absoluteTimeoutMs,
    );
  }

  private snapshot(entry: Entry): SessionSnapshot {
    return {
      sessionId: entry.sessionId,
      characterId: entry.characterId,
      createdAt: entry.createdAt,
      lastActivityAt: entry.lastActivityAt,
      expiresAt: this.expiresAt(entry),
    };
  }

  private remove(key: string, entry: Entry): void {
    this.sessions.delete(key);
    clearTimeout(entry.timer);
    entry.turns.length = 0;
    entry.controller.abort();
  }

  private live(key: string | undefined): Entry | undefined {
    if (!key) return undefined;
    const entry = this.sessions.get(key);
    if (entry && this.now() >= this.expiresAt(entry)) {
      this.remove(key, entry);
      return undefined;
    }
    return entry;
  }

  private scheduleExpiry(key: string, entry: Entry): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.live(key) === entry) this.scheduleExpiry(key, entry);
    }, Math.max(1, this.expiresAt(entry) - this.now()));
    entry.timer.unref();
  }

  private pruneRetired(): void {
    for (const [key, { expiresAt }] of this.retired) {
      if (this.now() >= expiresAt) this.retired.delete(key);
    }
  }

  private startToken(startId: string, sessionId: string): string {
    return createHmac("sha256", this.startSecret).update(startId).update(sessionId).digest("base64url");
  }

  start(previousToken: string | undefined, attempt: SessionStartAttempt, previousSession?: SessionHandle) {
    const now = this.now();
    for (const [id, record] of this.starts) {
      if (now >= record.expiresAt) this.starts.delete(id);
    }
    const originalKey = this.key(previousToken);
    const proofHash = createHash("sha256").update(attempt.proof).digest("hex");
    const existing = this.starts.get(attempt.id);
    if (existing) {
      // A changed browser cookie must not join or replace that tab's session.
      if (proofHash !== existing.proofHash ||
          (originalKey !== existing.originalKey && originalKey !== existing.issuedKey)) {
        throw new SessionError("REQUEST_CONFLICT", 409, "대화 시작 요청이 현재 브라우저 세션과 일치하지 않습니다. 다시 시작해 주세요.");
      }
      const issued = this.live(existing.issuedKey);
      if (!issued) throw this.expired();
      return { token: this.startToken(attempt.id, issued.sessionId), session: this.snapshot(issued) };
    }
    // Only a known replay can bypass the older streamed-request guard.
    previousSession?.assertActive();
    if (this.starts.size >= MAX_START_ATTEMPTS) {
      throw new SessionError("UNAVAILABLE", 503, "현재 대화 인원이 많습니다. 잠시 후 다시 시작해 주세요.");
    }
    const sessionId = randomUUID();
    const token = this.startToken(attempt.id, sessionId);
    const created = this.issueSession(previousToken, { token, sessionId });
    this.starts.set(attempt.id, {
      originalKey, issuedKey: this.key(token)!, proofHash, expiresAt: now + this.absoluteTimeoutMs,
    });
    return created;
  }

  private nextGeneration(): string {
    return `${this.browserEpoch}.${++this.browserSequence}`;
  }

  private browserKey(token: string | undefined): string | undefined {
    if (!token || !/^v2\.[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    return createHash("sha256").update(token).digest("hex");
  }

  private liveBrowser(key: string | undefined): BrowserEntry | undefined {
    if (!key) return undefined;
    const browser = this.browsers.get(key);
    if (browser && this.now() >= browser.expiresAt) {
      this.browsers.delete(key);
      return undefined;
    }
    return browser;
  }

  private requireBrowser(token: string | undefined): BrowserEntry {
    const browser = this.liveBrowser(this.browserKey(token));
    if (!browser) throw this.expired();
    return browser;
  }

  private renewBrowser(browser: BrowserEntry): void {
    browser.expiresAt = this.now() + Math.max(BROWSER_RETENTION_MS, this.absoluteTimeoutMs);
  }

  private currentBrowserSession(browser: BrowserEntry): Entry | undefined {
    if (!browser.sessionKey) return undefined;
    const current = this.live(browser.sessionKey);
    if (!current) {
      browser.sessionKey = undefined;
      browser.generation = this.nextGeneration();
    }
    return current;
  }

  bootstrapBrowser(bootstrapId: string, existingToken?: string) {
    const digest = createHmac("sha256", this.browserSecret).update(bootstrapId).digest("base64url");
    const token = `v2.${digest}`;
    const key = this.browserKey(token)!;
    const existingKey = this.browserKey(existingToken);
    if (existingKey !== key && this.liveBrowser(existingKey)) throw this.conflict();

    let browser = this.liveBrowser(key);
    if (!browser) {
      for (const seen of this.browsers.keys()) this.liveBrowser(seen);
      if (this.browsers.size >= MAX_BROWSERS) throw this.unavailable();
      browser = { generation: this.nextGeneration(), expiresAt: 0 };
      this.browsers.set(key, browser);
    }
    this.renewBrowser(browser);
    return { token, ...this.browserStatus(token) };
  }

  browserStatus(token: string | undefined) {
    const browser = this.requireBrowser(token);
    const active = this.currentBrowserSession(browser);
    return { generation: browser.generation, session: active ? this.snapshot(active) : null };
  }

  private pruneBrowserStarts(): void {
    const now = this.now();
    for (const [attempt, record] of this.browserStarts) {
      if (now >= record.expiresAt) this.browserStarts.delete(attempt);
    }
  }

  private browserStartKey(token: string | undefined, id: string): string {
    return `${this.browserKey(token)}:${id}`;
  }

  private committedBrowserStart(browser: BrowserEntry, active: Entry | undefined, start: BrowserStart) {
    const committed = start.committed;
    if (!committed || !active || browser.generation !== committed.generation ||
        active.sessionId !== committed.session.sessionId) throw this.conflict();
    return committed;
  }

  prepareBrowserSession(token: string | undefined, expected: string, id: string) {
    const browser = this.requireBrowser(token);
    const active = this.currentBrowserSession(browser);
    this.pruneBrowserStarts();
    const key = this.browserStartKey(token, id);
    const previous = this.browserStarts.get(key);
    if (previous) {
      if (previous.expected !== expected) throw this.conflict();
      if (previous.committed) return { status: "committed" as const, ...this.committedBrowserStart(browser, active, previous) };
      if (browser.generation !== expected) throw this.conflict();
      return { status: "prepared" as const, sessionId: previous.sessionId };
    }
    if (browser.generation !== expected) throw this.conflict();
    if (this.browserStarts.size >= MAX_START_ATTEMPTS) throw this.unavailable();
    const sessionId = randomUUID();
    this.browserStarts.set(key, { expected, sessionId, expiresAt: this.now() + this.absoluteTimeoutMs });
    return { status: "prepared" as const, sessionId };
  }

  commitBrowserSession(token: string | undefined, expected: string, id: string, sessionId: string) {
    const browser = this.requireBrowser(token);
    const active = this.currentBrowserSession(browser);
    this.pruneBrowserStarts();
    const start = this.browserStarts.get(this.browserStartKey(token, id));
    if (!start || start.expected !== expected || start.sessionId !== sessionId) throw this.conflict();
    if (start.committed) return this.committedBrowserStart(browser, active, start);
    if (browser.generation !== expected) throw this.conflict();
    // Validation and replacement are synchronous: no competing request can
    // change the browser generation between this check and activation.
    const created = this.activateSession(browser.sessionKey, {
      token: randomBytes(32).toString("base64url"), sessionId,
    });
    browser.sessionKey = this.key(created.token)!;
    browser.generation = this.nextGeneration();
    this.renewBrowser(browser);
    // A late commit must remain replayable for the entire lifetime of the
    // session, even when its preparation was close to expiring.
    start.expiresAt = created.session.createdAt + this.absoluteTimeoutMs;
    start.committed = { generation: browser.generation, session: created.session };
    return start.committed;
  }

  authenticateBrowserSession(token: string | undefined, generation: string | null, sessionId: string | null, touch: boolean) {
    const browser = this.requireBrowser(token);
    const active = this.currentBrowserSession(browser);
    if (!active || generation !== browser.generation || sessionId !== active.sessionId) throw this.expired();
    return this.authenticateKey(browser.sessionKey, touch);
  }

  deleteBrowserSession(token: string | undefined, generation: string | null, sessionId: string | null): void {
    const browser = this.requireBrowser(token);
    const active = this.currentBrowserSession(browser);
    if (!active || generation !== browser.generation || sessionId !== active.sessionId) throw this.conflict();
    const key = browser.sessionKey!;
    browser.sessionKey = undefined;
    browser.generation = this.nextGeneration();
    this.renewBrowser(browser);
    this.remove(key, active);
  }

  create(previousToken?: string): { token: string; session: SessionSnapshot } {
    return this.issueSession(previousToken);
  }

  private issueSession(
    previousToken: string | undefined, credentials?: { token: string; sessionId: string },
  ): { token: string; session: SessionSnapshot } {
    this.pruneRetired();
    const previousKey = this.key(previousToken);
    const retired = previousKey === undefined ? undefined : this.retired.get(previousKey);
    if (retired && !retired.canStartAgain) throw this.expired();
    // Fail closed instead of evicting replay protection under excessive churn.
    // Revoking existing sessions can add at most maxSessions extra hashes.
    if (this.retired.size >= MAX_RETIRED_TOKENS) throw this.unavailable();
    const created = this.activateSession(previousKey, credentials);
    if (previousKey) this.retired.set(previousKey, {
      expiresAt: created.session.createdAt + this.absoluteTimeoutMs, canStartAgain: false,
    });
    return created;
  }

  private activateSession(
    previousKey: string | undefined, credentials?: { token: string; sessionId: string },
  ): { token: string; session: SessionSnapshot } {
    for (const key of this.sessions.keys()) this.live(key);
    const previous = this.live(previousKey);
    if (this.sessions.size >= this.maxSessions && !previous) throw this.unavailable();
    // No await between replacing the old session and inserting the new one.
    const token = credentials?.token ?? randomBytes(32).toString("base64url");
    const key = this.key(token)!;
    const now = this.now();
    const entry: Entry = {
      sessionId: credentials?.sessionId ?? randomUUID(), characterId: "sejong", createdAt: now,
      lastActivityAt: now, controller: new AbortController(), turns: [],
    };
    if (previous && previousKey) this.remove(previousKey, previous);
    this.sessions.set(key, entry);
    this.scheduleExpiry(key, entry);
    return { token, session: this.snapshot(entry) };
  }

  authenticate(token: string | undefined, touch = true): SessionHandle {
    return this.authenticateKey(this.key(token), touch);
  }

  private authenticateKey(key: string | undefined, touch: boolean): SessionHandle {
    const entry = this.live(key);
    if (!entry || !key) throw this.expired();
    if (touch) {
      entry.lastActivityAt = this.now();
      this.scheduleExpiry(key, entry);
    }
    const assertActive = () => {
      if (this.live(key) !== entry) throw this.expired();
      return this.snapshot(entry);
    };
    return {
      assertActive,
      signal: entry.controller.signal,
      getRecentTurns: (limit = MAX_RECENT_TURNS) => {
        assertActive();
        return structuredClone(limit > 0 ? entry.turns.slice(-limit) : []);
      },
      getAnswer: (answerId) => {
        assertActive();
        return structuredClone(entry.turns.find(turn => turn.answer.answerId === answerId)?.answer);
      },
      appendApprovedTurn: (turn) => {
        assertActive();
        if (entry.turns.length >= MAX_COMPLETED_TURNS) {
          throw new SessionError("LIMIT_EXCEEDED", 429, "대화 횟수 한도에 도달했습니다. 새 대화를 시작해 주세요.");
        }
        if (entry.turns.some(item => item.answer.answerId === turn.answer.answerId)) {
          throw new SessionError("REQUEST_CONFLICT", 409, "이미 저장된 답변입니다.");
        }
        // Bound session memory as well as the number of completed turns.
        if (!turn.userText.trim() || turn.userText.length > 500 ||
            !turn.answer.text.trim() || turn.answer.text.length > 400 ||
            JSON.stringify(turn).length > 16_000) {
          throw new SessionError("INVALID_INPUT", 400, "저장할 대화의 크기나 내용이 올바르지 않습니다.");
        }
        entry.turns.push(structuredClone(turn));
      },
    };
  }

  revoke(token: string | undefined, expectedSessionId?: string): void {
    this.pruneRetired();
    const key = this.key(token);
    const entry = this.live(key);
    if (!entry || !key || (expectedSessionId !== undefined && expectedSessionId !== entry.sessionId)) return;
    this.retired.set(key, {
      expiresAt: this.now() + this.absoluteTimeoutMs,
      canStartAgain: expectedSessionId !== undefined,
    });
    this.remove(key, entry);
  }

  private unavailable(): SessionError {
    return new SessionError("UNAVAILABLE", 503, "현재 대화 인원이 많습니다. 잠시 후 다시 시작해 주세요.");
  }

  private conflict(): SessionError {
    return new SessionError("REQUEST_CONFLICT", 409, "다른 화면에서 대화가 변경되었습니다. 현재 상태를 다시 확인해 주세요.");
  }

  private expired(): SessionError {
    return new SessionError("SESSION_EXPIRED", 401, "대화가 만료되었습니다. 새 대화를 시작해 주세요.");
  }
}
