import "server-only";
import { NextRequest, NextResponse } from "next/server.js";
import type { CreateSessionResponse, DeleteSessionResponse, ErrorResponse } from "../../contracts/index.ts";
import { PREVIEW_START_VERSION, PREVIEW_START_VERSION_HEADER } from "../../lib/app-scope.ts";
import { SessionError, isSessionError, type SessionStore, type SessionHandle, type SessionSnapshot } from "./store.ts";

export interface SessionHttpConfig {
  origin: string;
  cookieName: string;
  cookiePath?: string;
  secure: boolean;
}

function isLoopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export function getSessionHttpConfig(request: Request): SessionHttpConfig {
  const configured = process.env.APP_ORIGIN;
  let url: URL;
  try {
    if (configured) {
      url = new URL(configured);
      if (configured !== url.origin) throw new Error("Use an origin without a path");
    } else {
      url = new URL(request.url);
      if (process.env.NODE_ENV === "production" || !isLoopback(url)) {
        throw new Error("APP_ORIGIN required");
      }
      // Next can normalize 127.0.0.1 to localhost in request.url. Only in
      // unconfigured local development, recover the actual loopback Host.
      // Never trust forwarded headers or infer a production origin this way.
      const host = request.headers.get("host");
      if (host !== null) {
        if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) {
          throw new Error("Loopback Host required");
        }
        url = new URL(`${url.protocol}//${host}`);
      }
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) {
      throw new Error("HTTPS required outside localhost");
    }
  } catch {
    throw new SessionError("UNAVAILABLE", 503, "서버의 접속 주소 설정을 확인하고 있습니다. 잠시 후 다시 시도해 주세요.");
  }
  const previewPath = process.env.NEXT_PUBLIC_SEJONG_BASE_PATH;
  const cookieName = previewPath
    ? (url.protocol === "https:" ? "__Secure-sejong_preview_session" : "sejong_preview_session")
    : (url.protocol === "https:" ? "__Host-sejong_session" : "sejong_session");
  return {
    origin: url.origin,
    secure: url.protocol === "https:",
    cookieName,
    ...(previewPath ? { cookiePath: previewPath } : {}),
  };
}

export function checkSessionOrigin(request: Request, config: SessionHttpConfig): void {
  const origin = request.headers.get("origin");
  const isRead = request.method === "GET" || request.method === "HEAD";
  const fetchSite = request.headers.get("sec-fetch-site");
  if ((fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") ||
      (!isRead && origin !== config.origin) ||
      (isRead && origin !== null && origin !== config.origin)) {
    throw new SessionError("FORBIDDEN", 403, "허용된 서비스 화면에서 다시 시도해 주세요.");
  }
}

function readToken(request: NextRequest, config: SessionHttpConfig): string | undefined {
  return request.cookies.get(config.cookieName)?.value;
}

/** Reuse in AI/STT/TTS handlers. Polling and audio reads should pass touch: false. */
export function requireSession(
  request: NextRequest, store: SessionStore, config: SessionHttpConfig,
  { touch = true }: { touch?: boolean } = {},
) {
  checkSessionOrigin(request, config);
  const token = readToken(request, config);
  return config.cookiePath
    ? store.authenticateBrowserSession(token, request.headers.get("x-sejong-generation"), request.headers.get("x-sejong-session-id"), touch)
    : store.authenticate(token, touch);
}

export function sessionErrorResponse(error: unknown, requestId: string | null = null): NextResponse<ErrorResponse> {
  if (!isSessionError(error)) throw error;
  return NextResponse.json({
    status: "failed", code: error.code, message: error.message,
    retryable: error.code === "UNAVAILABLE", requestId,
  }, { status: error.httpStatus, headers: { "Cache-Control": "no-store" } });
}

function setCookie(
  response: NextResponse, config: SessionHttpConfig, token: string, clear = false,
): void {
  response.cookies.set(config.cookieName, token, {
    httpOnly: true, secure: config.secure, sameSite: "strict", path: config.cookiePath ?? "/",
    ...(clear ? { maxAge: 0, expires: new Date(0) } : {}),
  });
}

async function readSessionBody(request: Request, message: string): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new SessionError("INVALID_INPUT", 400, "JSON 형식의 시작 요청이 필요합니다.");
  }
  // Do not buffer an arbitrarily large or unbounded chunked request.
  const reader = request.body?.getReader();
  if (!reader) throw new SessionError("INVALID_INPUT", 400, "대화할 인물을 선택해 주세요.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) {
        void reader.cancel().catch(() => {});
        throw new Error("Body too large");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new SessionError("INVALID_INPUT", 400, message);
  } finally {
    reader.releaseLock();
  }
}

const creationError = "현재는 세종과의 대화만 시작할 수 있습니다. 요청 내용을 확인해 주세요.";
const previewStartUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function readCreationBody(request: Request): Promise<void> {
  const body = await readSessionBody(request, creationError);
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !("characterId" in body) || body.characterId !== "sejong") {
    throw new SessionError("INVALID_INPUT", 400, creationError);
  }
}

function describeSession(session: SessionSnapshot): CreateSessionResponse {
  return {
    status: "created", sessionId: session.sessionId, characterId: session.characterId,
    expiresAt: new Date(session.expiresAt).toISOString(),
    intro: "반갑구나. 나 세종에게 궁금한 것을 물어보거라.",
    suggestedQuestions: ["훈민정음은 왜 만들었나요?", "백성을 위해 어떤 일을 했나요?"],
  };
}

type BrowserSessionResponse = { status: "current"; generation: string; session: CreateSessionResponse | null };
type BrowserStartResponse = CreateSessionResponse & { generation: string };
type BrowserPrepareResponse = { status: "prepared"; sessionId: string };

function readPreviewStartHeaders(request: Request): { generation: string; id: string } {
  // An older tab can read the latest generation even when it cannot open the latest archive.
  if (request.headers.get(PREVIEW_START_VERSION_HEADER) !== PREVIEW_START_VERSION) {
    throw new SessionError("CLIENT_UPDATE_REQUIRED", 409, "테스트 버전이 업데이트됐어요. 이 탭을 새로고침해 주세요.");
  }
  const generation = request.headers.get("x-sejong-generation");
  if (!generation) throw new SessionError("REQUEST_CONFLICT", 409, "대화 상태를 다시 확인해 주세요.");
  const id = request.headers.get("x-sejong-start-id");
  if (!id || !previewStartUuid.test(id)) throw new SessionError("INVALID_INPUT", 400, creationError);
  return { generation, id: id.toLowerCase() };
}

export async function browserSessionResponse(
  request: NextRequest, store: SessionStore, config: SessionHttpConfig,
): Promise<NextResponse<BrowserSessionResponse | ErrorResponse>> {
  const headers = { "Cache-Control": "no-store" };
  if (!config.cookiePath) return new NextResponse(null, { status: 404, headers });
  try {
    checkSessionOrigin(request, config);
    const existingToken = readToken(request, config);
    let state: ReturnType<SessionStore["browserStatus"]>;
    let token: string | undefined;
    if (request.method === "POST") {
      const message = "브라우저 식별자를 확인해 주세요.";
      const body = await readSessionBody(request, message);
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
          !("bootstrapId" in body) || typeof body.bootstrapId !== "string" || !/^[0-9a-f]{64}$/.test(body.bootstrapId)) {
        throw new SessionError("INVALID_INPUT", 400, message);
      }
      const bootstrapped = store.bootstrapBrowser(body.bootstrapId, existingToken);
      state = bootstrapped;
      token = bootstrapped.token;
    } else {
      state = store.browserStatus(existingToken);
    }
    const response = NextResponse.json<BrowserSessionResponse>({
      status: "current", generation: state.generation, session: state.session ? describeSession(state.session) : null,
    }, { headers });
    if (token) setCookie(response, config, token);
    return response;
  } catch (error) {
    return sessionErrorResponse(error);
  }
}

export async function createSessionResponse(
  request: NextRequest, store: SessionStore, config: SessionHttpConfig,
): Promise<NextResponse<CreateSessionResponse | BrowserStartResponse | ErrorResponse>> {
  try {
    checkSessionOrigin(request, config);
    const id = request.headers.get("x-sejong-start-id");
    const previousToken = readToken(request, config);
    if (config.cookiePath) {
      const start = readPreviewStartHeaders(request);
      store.browserStatus(previousToken);
      const candidate = request.headers.get("x-sejong-session-id");
      if (!candidate || !previewStartUuid.test(candidate)) {
        throw new SessionError("REQUEST_CONFLICT", 409, "대화 상태를 다시 확인해 주세요.");
      }
      await readCreationBody(request);
      const started = store.commitBrowserSession(previousToken, start.generation, start.id, candidate.toLowerCase());
      return NextResponse.json<BrowserStartResponse>({ ...describeSession(started.session), generation: started.generation }, {
        status: 201, headers: { "Cache-Control": "no-store" },
      });
    }
    const proof = request.headers.get("x-sejong-start-proof");
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    if (request.headers.has("x-sejong-session-recovery") ||
        ((id !== null || proof !== null) && (!id || !proof || !uuid.test(id) || !uuid.test(proof) || id === proof))) {
      throw new SessionError("INVALID_INPUT", 400, "대화 시작 요청 내용을 확인해 주세요.");
    }
    let previousSession: SessionHandle | undefined;
    if (previousToken) {
      try {
        previousSession = store.authenticate(previousToken, false);
      } catch (error) {
        // The store decides if an inactive cookie can start a fresh session.
        if (!isSessionError(error) || error.code !== "SESSION_EXPIRED") throw error;
      }
    }
    await readCreationBody(request);
    // Reading a streamed body yields. A concurrent reset/replacement must win
    // over this older request; do not resurrect it with a late Set-Cookie.
    const attempt = id && proof ? { id, proof } : null;
    if (!attempt) previousSession?.assertActive();
    const { token, session } = attempt
      ? store.start(previousToken, attempt, previousSession)
      : store.create(previousToken);
    const response = NextResponse.json<CreateSessionResponse>(describeSession(session), {
      status: 201, headers: { "Cache-Control": "no-store" },
    });
    setCookie(response, config, token);
    return response;
  } catch (error) {
    return sessionErrorResponse(error);
  }
}

export async function prepareSessionResponse(
  request: NextRequest, store: SessionStore, config: SessionHttpConfig,
): Promise<NextResponse<BrowserPrepareResponse | BrowserStartResponse | ErrorResponse>> {
  const headers = { "Cache-Control": "no-store" };
  if (!config.cookiePath) return new NextResponse(null, { status: 404, headers });
  try {
    checkSessionOrigin(request, config);
    const start = readPreviewStartHeaders(request);
    const token = readToken(request, config);
    store.browserStatus(token);
    await readCreationBody(request);
    const result = store.prepareBrowserSession(token, start.generation, start.id);
    if (result.status === "prepared") {
      return NextResponse.json<BrowserPrepareResponse>({ status: "prepared", sessionId: result.sessionId }, { headers });
    }
    return NextResponse.json<BrowserStartResponse>({ ...describeSession(result.session), generation: result.generation }, { headers });
  } catch (error) {
    return sessionErrorResponse(error);
  }
}

export function deleteSessionResponse(
  request: NextRequest, store: SessionStore, config: SessionHttpConfig,
): NextResponse<DeleteSessionResponse | ErrorResponse> {
  try {
    checkSessionOrigin(request, config);
    const target = request.headers.get("x-sejong-session-id");
    const token = readToken(request, config);
    if (config.cookiePath) {
      store.deleteBrowserSession(token, request.headers.get("x-sejong-generation"), target);
      return NextResponse.json<DeleteSessionResponse>({ status: "deleted" }, { headers: { "Cache-Control": "no-store" } });
    }
    if (target !== null && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(target)) {
      throw new SessionError("INVALID_INPUT", 400, "삭제할 대화의 식별자를 확인해 주세요.");
    }
    // Missing/expired cookies and scoped requests for a different session are no-ops.
    store.revoke(token, target ?? undefined);
    const response = NextResponse.json<DeleteSessionResponse>(
      { status: "deleted" }, { headers: { "Cache-Control": "no-store" } },
    );
    // A scoped response may arrive after a newer tab has installed its cookie.
    if (target === null) setCookie(response, config, "", true);
    return response;
  } catch (error) {
    return sessionErrorResponse(error);
  }
}
