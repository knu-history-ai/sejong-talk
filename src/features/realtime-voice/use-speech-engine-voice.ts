"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { SessionBinding } from "../chat/session-v2";
import type { ConversationContext } from "../../lib/conversation-context";
import { startSpeechEngineVoice, type StartSession, type VoiceController } from "./speech-engine-client";
import { canStartVoice, createVoiceCloseScope, initialVoiceState, voiceReducer, type VoiceCloseScope } from "./voice-state";

/** SDK는 브라우저에서만 불러온다(서버 렌더링·테스트에서 WebRTC 의존성을 피함). */
const loadStartSession: () => Promise<StartSession> = async () => {
  const { Conversation } = await import("@elevenlabs/client");
  return (options) => Conversation.startSession(options);
};

/**
 * 실시간 음성 PoC 화면(#93/PR #94)에서 쓰는 훅.
 * state.phase로 '듣는 중'·'답변 준비 중'·'답변 중'을, state.error로 오류 안내를 고른다.
 */
export function useSpeechEngineVoice(
  binding?: SessionBinding | null,
  prepareBinding?: (signal: AbortSignal) => Promise<SessionBinding>,
  closeScope?: VoiceCloseScope,
  prepareContext?: () => Promise<ConversationContext>,
) {
  const [state, dispatch] = useReducer(voiceReducer, initialVoiceState);
  const controller = useRef<VoiceController | null>(null);
  const [localClose] = useState(createVoiceCloseScope);
  const pendingClose = closeScope ?? localClose;
  const trackClose = useCallback((closing: Promise<void>) => {
    localClose.track(closing);
    closeScope?.track(closing);
  }, [closeScope, localClose]);
  const pendingBinding = useRef<AbortController | null>(null);
  const starting = useRef(false);
  const epoch = useRef(0);
  const disposed = useRef(false);

  const start = useCallback(async () => {
    if (disposed.current || starting.current || controller.current || !canStartVoice(state.phase)) return;
    // state의 다음 렌더보다 먼저 잠근다. SDK import도 이 시작 시도에 포함한다.
    starting.current = true;
    const attempt = ++epoch.current;
    dispatch({ type: "start", at: performance.now() });
    try {
      // 탭 복귀나 새 대화에서도 이전 SDK 연결과 endSession 정리가 끝나기 전에는
      // 새 마이크·토큰·SDK 연결을 시작하지 않는다.
      await pendingClose.wait();
      if (disposed.current || epoch.current !== attempt) return;
      let expected = binding;
      if (prepareBinding) {
        const preparation = new AbortController();
        pendingBinding.current = preparation;
        try { expected = await prepareBinding(preparation.signal); }
        catch {
          if (!disposed.current && epoch.current === attempt) dispatch({ type: "fail", code: "sessionExpired" });
          return;
        } finally {
          if (pendingBinding.current === preparation) pendingBinding.current = null;
        }
      }
      if (disposed.current || epoch.current !== attempt) return;
      const context = await prepareContext?.();
      if (disposed.current || epoch.current !== attempt) return;
      const startSession = await loadStartSession().catch(() => undefined);
      if (disposed.current || epoch.current !== attempt) return;
      controller.current = startSpeechEngineVoice((event) => {
        if (!disposed.current && epoch.current === attempt) dispatch(event);
      }, {
        getUserMedia: navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices),
        isSecureContext: window.isSecureContext,
        fetchImpl: fetch.bind(window),
        binding: expected,
        context,
        measureTurns: process.env.NEXT_PUBLIC_SEJONG_BASE_PATH === "/sejong-review",
        startSession,
      });
    } catch {
      if (!disposed.current && epoch.current === attempt) dispatch({ type: "fail", code: "sessionExpired" });
    } finally {
      // 취소된 이전 import가 새 시작의 잠금을 풀지 않게 한다.
      if (epoch.current === attempt) starting.current = false;
    }
  }, [binding, pendingClose, prepareBinding, prepareContext, state.phase]);

  const stop = useCallback(async () => {
    const stopping = ++epoch.current;
    starting.current = false;
    pendingBinding.current?.abort();
    const current = controller.current;
    controller.current = null;
    if (!disposed.current) dispatch({ type: "endRequested" });
    if (current) trackClose(current.stop());
    await localClose.wait();
    if (!disposed.current && epoch.current === stopping) {
      dispatch({ type: "disconnected", byUser: true });
    }
  }, [localClose, trackClose]);

  // 오류·연결 끊김으로 끝났으면 오류 안내는 그대로 두고 연결만 정리한다.
  useEffect(() => {
    if (state.phase === "error" || state.phase === "ended") {
      ++epoch.current;
      starting.current = false;
      pendingBinding.current?.abort();
      const current = controller.current;
      controller.current = null;
      if (current) trackClose(current.dispose());
    }
  }, [state.phase, trackClose]);

  // 화면을 떠나거나 탭을 닫으면 마이크·재생을 확실히 끈다.
  useEffect(() => {
    disposed.current = false;
    const leave = () => {
      disposed.current = true;
      ++epoch.current;
      starting.current = false;
      pendingBinding.current?.abort();
      const current = controller.current;
      controller.current = null;
      if (current) trackClose(current.dispose());
    };
    // 뒤로 가기로 BFCache 화면이 복원되면 자동 재연결하지 않고 새 시작을 허용한다.
    const resume = () => {
      if (!disposed.current) return;
      disposed.current = false;
      dispatch({ type: "disconnected", byUser: true });
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", resume);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", resume);
      leave();
    };
  }, [trackClose]);

  return { state, start, stop };
}
