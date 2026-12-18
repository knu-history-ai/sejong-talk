"use client";

import Image from "next/image";
import type { TurnResponse } from "@/contracts";
import { appPath, APP_SESSION_CHANGE_KEY } from "../../lib/app-scope";
import { browserUuid } from "../../lib/browser-uuid";
import { requestSampleTurn } from "./sample-turn";
import { CHAT_CLEAR_EVENT_KEY, CHAT_HISTORY_KEY, clearAllSavedChats, getHistoryAnswer, mergeConversationTurns, readSavedChats, saveChat, type Conversation, type OrderedVoiceLine, type SavedChat } from "./chat-history";
import { markTurnActivity, persistPreviewTranscript, useArchiveTurnVisibility, type PreviewTranscript } from "./use-preview-history";
import { ChatVoiceButton } from "../voice-input/chat-voice-button";
import {
  abandonArchiveDeletion, archiveAccepts, archiveObservationPredates, archiveSessionBoundary, beginArchiveDeletion, finishArchiveLegacyDeletion, finishArchiveServerDeletion, LegacyArchiveMarkerUnverifiedError, prepareArchiveForStart, readArchive, readArchiveDeletionState, readReservedArchiveDeletion, reserveArchiveDeletion, turnSurvives,
  type ArchiveDeletion, type ArchiveDeletionState, type ArchivePosition, type ArchiveSnapshot,
} from "./chat-history-v2";
import { archiveChangeKey, createPreviewStarter, deletePreviewSession, isPreviewSessionExpired, isPreviewUpdateRequired, notifyPreview, previewChannel, previewSessions, readDeletionPointer, storeDeletionPointer, type SessionBinding } from "./session-v2";
import { ChatAnswerAudio } from "../voice-output/chat-answer-audio";
import { ChatTransportError, createChatSession, deleteChatSession, newChatStartAttempt, restorePendingChatStart, storePendingChatStart, previewContextAnswerIds, requestTurn, cancelTurn } from "./api";
import { FormEvent, KeyboardEvent, ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { VoiceTimingPanel } from "../realtime-voice/VoiceTimingPanel";
import { useSpeechEngineVoice } from "@/features/realtime-voice/use-speech-engine-voice";
import { canStartVoice, createVoiceCloseScope, VOICE_ERROR_MESSAGES, type VoiceCloseScope, type VoiceLine, type VoicePhase } from "@/features/realtime-voice/voice-state";

type IconName = "arrow" | "clock" | "plus" | "close" | "mic" | "send" | "speaker" | "document" | "chevron" | "info";

const suggestions = ["한글은 왜 만들었나요?", "백성을 위해 어떤 일을 했나요?", "장영실은 어떤 사람인가요?"];
const archiveAlreadyCleared = "다른 탭에서 기록을 삭제했어요. 현재 목록을 확인한 뒤 다시 선택해 주세요.";
const archiveConfirmationUnavailable = "문답을 보관했지만 최신 기록을 확인하지 못했어요. 이전 대화에서 다시 확인해 주세요.";
type DeleteIntent = { id: string; archiveGeneration: string; target: SessionBinding | null; targetStart?: ArchivePosition; confirmation?: ArchivePosition };
type TurnPublication = { awaitingArchiveRead: boolean; publish: () => void };

const welcome = "만나서 반갑구나. 내게 궁금한 것이 있느냐? 한글부터 조선의 일상까지, 함께 이야기해 보자꾸나.";
const FIXED_ANSWERS: Record<string, { text: string; sources: { id: string; title: string; institution: string; url: string }[] }> = {
  "한글은왜만들었나요?": {
    text: "우리말이 중국말과 달라 한자로는 백성들이 자기 생각을 글로 나타내기 어려웠단다. 그래서 누구나 쉽게 익혀 날마다 쓸 수 있는 글자를 만들고자 했지. 《훈민정음》 서문에도 백성이 뜻을 펼 수 있도록 새 글자를 만들었다고 밝혔단다.",
    sources: [{ id: "hunminjeongeum-preface", title: "훈민정음 서문과 창제 취지", institution: "국립한글박물관", url: "https://www.hangeul.go.kr/webzine/201705/sub1_2.html" }],
  },
  "훈민정음은왜만들었나요?": {
    text: "우리말이 중국말과 달라 한자로는 백성들이 자기 생각을 글로 나타내기 어려웠단다. 그래서 누구나 쉽게 익혀 날마다 쓸 수 있는 글자를 만들고자 했지. 《훈민정음》 서문에도 백성이 뜻을 펼 수 있도록 새 글자를 만들었다고 밝혔단다.",
    sources: [{ id: "hunminjeongeum-preface", title: "훈민정음 서문과 창제 취지", institution: "국립한글박물관", url: "https://www.hangeul.go.kr/webzine/201705/sub1_2.html" }],
  },
  "백성을위해어떤일을했나요?": {
    text: "백성의 삶을 더 편안하게 하려고 여러 일을 했단다. 우리말을 적기 쉽게 훈민정음을 만들고, 우리 풍토에 맞는 농사법을 담은 《농사직설》을 펴내 농민들에게 보급했지. 비의 양을 재는 측우기를 만들고 전국에서 강우량을 살피게 하여 농사에 도움이 되는 정보도 모으도록 했단다.",
    sources: [
      { id: "sejong-agriculture", title: "농사직설", institution: "한국민족문화대백과사전", url: "https://encykorea.aks.ac.kr/Article/E0013114" },
      { id: "sejong-rain-gauge", title: "측우기", institution: "한국민족문화대백과사전", url: "https://encykorea.aks.ac.kr/Article/E0058337" },
    ],
  },
};

function makeFixedTurn(question: string): Conversation | null {
  const fixed = FIXED_ANSWERS[question.replace(/\s+/g, "")];
  if (!fixed) return null;
  return { question, fixed: true, status: "answered", answer: {
    answerId: `fixed_${browserUuid()}`, kind: "grounded", text: fixed.text, factIds: [], sources: fixed.sources,
    personaVersion: "sejong-fixed-answer-v1", contentVersion: "sejong-fixed-answer-v1",
  } };
}

export function ChatExperience({ voiceModeEnabled = false, voiceConfigured = false }: { voiceModeEnabled?: boolean; voiceConfigured?: boolean } = {}) {
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const [checkingPreviewSession, setCheckingPreviewSession] = useState(previewSessions);
  const sessionIdRef = useRef<string | null>(null);
  const binding = useRef<SessionBinding | null>(null);
  const starter = useRef<ReturnType<typeof createPreviewStarter> | null>(null);
  const archiveSnapshot = useRef<ArchiveSnapshot | null>(null);
  const previewChanges = useRef(0);
  const retiredArchiveInstances = useRef(new Set<string>());
  const previewTranscript = useRef<PreviewTranscript | null>(null);
  const turnPublications = useRef(new Map<"text" | "voice", TurnPublication>());
  const previewVoiceFrozen = useRef(false);
  const deleteIntent = useRef<DeleteIntent | null>(null);
  const deletionState = useRef<ArchiveDeletionState | null>(null);
  const [deletionsPending, setDeletionsPending] = useState(false);
  const [unfinishedClick, setUnfinishedClick] = useState<string | null>(null);
  const finishingDeletionRef = useRef(false);
  const [finishingDeletion, setFinishingDeletion] = useState(false);
  const startAttempt = useRef<ReturnType<typeof newChatStartAttempt> | null>(null);
  const [intro, setIntro] = useState(welcome);
  const [recommended, setRecommended] = useState(suggestions);
  const answerCancellation = useRef<{ requestId: string; sent: boolean } | null>(null);
  const [started, setStarted] = useState(false);
  const [showSamples, setShowSamples] = useState(false);
  const [question, setQuestion] = useState("");
  const [voiceBusy, setVoiceBusy] = useState(false);
  const focusAfterVoice = useRef(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [previewUpdateMessage, setPreviewUpdateMessage] = useState("");
  const [failNextAnswer, setFailNextAnswer] = useState(false);
  const [answerPhase, setAnswerPhase] = useState<"waiting" | "saving" | null>(null);
  const loading = answerPhase !== null;
  const [sourceOpen, setSourceOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const archiveListRead = useRef<symbol | null>(null);
  const archiveFocus = useRef<{ dialog: HTMLDialogElement; key: string } | null>(null);
  const [archiveListStatus, setArchiveListStatus] = useState<"loading" | "ready" | "unavailable">(previewSessions ? "loading" : "ready");
  const [savedChats, setSavedChats] = useState<SavedChat[]>([]);
  const [selectedChat, setSelectedChat] = useState<SavedChat | null>(null);
  const [archiveError, setArchiveError] = useState("");
  const [archiveListError, setArchiveListError] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [skippedArchiveRecords, setSkippedArchiveRecords] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const archiveId = useRef<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [autoListen, setAutoListen] = useState(false);
  const [questionMode, setQuestionMode] = useState<"text" | "voice">("text");
  const [voiceRevision, setVoiceRevision] = useState(0);
  const [voiceLines, setVoiceLines] = useState<OrderedVoiceLine[]>([]);
  const [homeConfirm, setHomeConfirm] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [notice, setNotice] = useState("");
  const [history, setHistory] = useState<Conversation[]>([]);
  const activeRequest = useRef<AbortController | null>(null);
  const cancelAudio = useRef<(() => void) | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const cancelButton = useRef<HTMLButtonElement | null>(null);
  const focusedCancelButton = useRef<HTMLButtonElement | null>(null);
  const dialogue = useRef<HTMLDivElement>(null);
  const sourceCard = useRef<HTMLDivElement>(null);
  const voiceStop = useRef<(() => Promise<void>) | null>(null);
  const voiceStart = useRef<(() => void) | null>(null);
  const [voicePhase, setVoicePhase] = useState<VoicePhase>("idle");
  const voiceTurnRef = useRef<HTMLParagraphElement>(null);
  const [voiceTurnHidden, setVoiceTurnHidden] = useState(false);
  const [pendingVoiceClose] = useState(createVoiceCloseScope);
  const fixedSpeech = useRef<SpeechSynthesisUtterance | null>(null);
  const nextOrder = useRef(0);
  const historyRef = useRef<Conversation[]>([]);
  const voiceLinesRef = useRef<OrderedVoiceLine[]>([]);
  const chatClearToken = useRef<string | null>(null);
  const clearGeneration = useRef(0);
  const { visibleOrders, setVisibleOrders, applyTurnCutoff } = useArchiveTurnVisibility();

  function publishTurn(channel: "text" | "voice", entry: TurnPublication) {
    if (turnPublications.current.get(channel) !== entry) return;
    turnPublications.current.delete(channel);
    entry.publish();
    if (![...turnPublications.current.values()].some(other => other.awaitingArchiveRead)) {
      setNotice(current => current === archiveConfirmationUnavailable ? "" : current);
    }
  }

  async function checkpoint(owner: PreviewTranscript, changedOrders: number[], channel: "text" | "voice", publish: () => void): Promise<boolean> {
    const entry = { awaitingArchiveRead: false, publish };
    turnPublications.current.set(channel, entry);
    if (changedOrders.length) {
      const state = deletionState.current;
      const access = state && transcriptArchiveAccess(owner, state);
      markTurnActivity(owner, changedOrders, { knownCutoff: access?.kind === "trim" ? access.through : undefined });
    }
    const revision = archiveSnapshot.current?.revision ?? -1;
    let snapshot: ArchiveSnapshot | undefined;
    try {
      snapshot = await persistPreviewTranscript(owner, historyRef.current, voiceLinesRef.current);
    } catch {
      if (previewTranscript.current === owner) {
        setNotice("문답을 보관하지 못했어요. 저장 공간을 확인하고 홈에서 다시 보관해 주세요.");
      }
    }
    if (snapshot && snapshot.revision > revision) notifyPreview("turn");
    if (previewTranscript.current !== owner) return Boolean(snapshot);
    try {
      // The write can commit before another tab clears it, even if its completion arrives later.
      // Reconcile the current cutoff before exposing either the cached rows or live transcript.
      const verified = await readArchiveDeletionState();
      if (previewTranscript.current !== owner) return Boolean(snapshot);
      applyDeletionState(verified);
      if (previewTranscript.current !== owner || turnPublications.current.get(channel) !== entry) return Boolean(snapshot);
      // A completed verification callback can itself arrive late. Make the decision to
      // publish inside a fresh read, while another tab cannot commit a newer cutoff.
      await readArchiveDeletionState(current => {
        if (previewTranscript.current !== owner || turnPublications.current.get(channel) !== entry) return;
        applyDeletionState(current);
        if (previewTranscript.current !== owner) return;
        if (snapshot && !obsoleteArchiveSnapshot(snapshot)) applyArchiveSnapshot(snapshot);
        publishTurn(channel, entry);
      });
    } catch {
      if (turnPublications.current.get(channel) === entry) {
        entry.awaitingArchiveRead = true;
        if (snapshot) setNotice(archiveConfirmationUnavailable);
      }
    }
    return Boolean(snapshot);
  }

  function setHistoryState(next: Conversation[] | ((prev: Conversation[]) => Conversation[]), changedOrders: number[] = []) {
    const before = historyRef.current;
    const updated = typeof next === "function" ? next(before) : next;
    if (updated.length === before.length && updated.every((item, i) => item === before[i])) return;
    historyRef.current = updated;
    const owner = previewTranscript.current;
    if (!owner || !updated.length) {
      setHistory(updated);
      return;
    }
    // The answer becomes visible only after its archive write settles. A later reset or
    // retry takes ownership of rendering, even when this write completes afterwards.
    return checkpoint(owner, changedOrders, "text", () => {
      if (historyRef.current === updated) setHistory(updated);
    });
  }

  function receiveVoiceLines(lines: VoiceLine[], owner?: PreviewTranscript | null) {
    if (previewSessions && (previewVoiceFrozen.current || !owner || previewTranscript.current !== owner)) return;
    const saved = voiceLinesRef.current;
    // The speech hook now retains lines on reconnect. Append only the newly received suffix.
    const isPrefix = saved.length <= lines.length && saved.every((line, index) =>
      line.role === lines[index]?.role && line.text === lines[index]?.text);
    if (!isPrefix || lines.length === saved.length) return;
    const appended = lines.slice(saved.length).map(line => ({ ...line, order: nextOrder.current++,
      ...(owner && line.role === "user" ? { turnId: browserUuid() } : {}),
    }));
    const orders = appended.map(line => line.order);
    const last = saved.at(-1);
    // An answer received after a delete keeps its paired question, including across batches.
    if (last?.role === "user" && appended[0].role === "agent") orders.push(last.order);
    const updated = [...saved, ...appended];
    voiceLinesRef.current = updated;
    if (!owner) setVoiceLines(updated);
    else void checkpoint(owner, orders, "voice", () => {
      if (voiceLinesRef.current === updated) setVoiceLines(updated);
    });
  }

  useEffect(() => {
    if (previewSessions) {
      starter.current ??= createPreviewStarter();
      starter.current.restore();
    } else startAttempt.current ??= restorePendingChatStart();
    return () => {
      starter.current?.move();
      activeRequest.current?.abort();
      if (fixedSpeech.current) window.speechSynthesis?.cancel();
    };
  }, []);
  // The composer is disabled while recording; focus it once the transcript is ready to edit.
  useEffect(() => {
    if (voiceBusy || !focusAfterVoice.current) return;
    focusAfterVoice.current = false;
    input.current?.focus();
  }, [voiceBusy]);
  const setLegacyHistory = useEffectEvent(setHistoryState);
  const localRetryId = useEffectEvent(() => readDeletionPointer() ?? unfinishedClick);
  useEffect(() => {
    if (previewSessions) return;
    try { chatClearToken.current = window.localStorage.getItem(CHAT_CLEAR_EVENT_KEY); } catch { /* Storage may be unavailable. */ }
    const changed = (event: StorageEvent) => {
      if ((event.key === CHAT_HISTORY_KEY && event.newValue === null) || event.key === CHAT_CLEAR_EVENT_KEY) {
        clearGeneration.current += 1;
        chatClearToken.current = event.key === CHAT_CLEAR_EVENT_KEY ? event.newValue : window.localStorage.getItem(CHAT_CLEAR_EVENT_KEY);
        cancelAudio.current?.();
        stopFixedAnswerSpeech();
        void voiceStop.current?.();
        setSavedChats([]);
        setSelectedChat(null);
        setLegacyHistory([]);
        voiceLinesRef.current = [];
        setVoiceLines([]);
        nextOrder.current = 0;
        archiveId.current = null;
        activeRequest.current?.abort();
        activeRequest.current = null;
        answerCancellation.current = null;
        setAnswerPhase(null);
        setQuestion("");
        setHistoryOpen(false);
        setDeleteConfirm(false);
        setHomeConfirm(false);
        setSourceOpen(false);
        setResetOpen(false);
        setSessionExpired(false);
        setFailNextAnswer(false);
        setAutoListen(false);
        setSpeed(1);
        setQuestionMode("text");
        setVoiceRevision((value) => value + 1);
        setStarted(false);
        return;
      }
      if (!started || showSamples || event.key !== APP_SESSION_CHANGE_KEY) return;
      cancelAudio.current?.();
      const controller = activeRequest.current;
      activeRequest.current = null;
      answerCancellation.current = null;
      controller?.abort();
      setAnswerPhase(null);
      setLegacyHistory(items => items.map((item) => item.status === "loading" ? { ...item, status: "cancelled" } : item));
      setSessionExpired(true);
      setSourceOpen(false);
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [started, showSamples]);
  useEffect(() => {
    if (!previewSessions) return;
    let disposed = false;
    let channel: BroadcastChannel | undefined;
    try { if (typeof BroadcastChannel !== "undefined") channel = new BroadcastChannel(previewChannel); }
    catch { /* Storage and focus still notify this tab. */ }

    const verifySession = () => {
      const target = binding.current;
      const currentStarter = starter.current;
      if (!currentStarter) return;
      void currentStarter.observe().then(current => {
        if (!target || disposed || binding.current !== target || !started || showSamples) return;
        if (current.generation === target.generation && current.session?.sessionId === target.sessionId) return;
        void voiceStop.current?.();
        expireSession();
      }).catch(error => {
        if (!target || disposed || binding.current !== target || !started || showSamples || !isPreviewSessionExpired(error)) return;
        void voiceStop.current?.();
        expireSession();
      }).finally(() => {
        if (!disposed) setCheckingPreviewSession(false);
      });
    };
    let reservationRead = 0;
    const verifyReservation = () => {
      const read = ++reservationRead;
      const id = localRetryId();
      // A click in flight writes its tab pointer before reserving the deletion in IndexedDB.
      if (!id || (deleteIntent.current?.id === id && startingRef.current)) return;
      const current = () => !disposed && read === reservationRead && localRetryId() === id &&
        !(deleteIntent.current?.id === id && startingRef.current);
      void readReservedArchiveDeletion(id).then(reserved => {
        if (!current()) return;
        if (reserved) setUnfinishedClick(id);
        else forgetDeleteClick(id);
      }).catch(() => { if (current()) setUnfinishedClick(id); });
    };

    const notify = (kind: unknown) => {
      if (kind === "session" || kind === "archive") previewChanges.current += 1;
      if (kind === "session") verifySession();
      if (kind === "archive" || kind === "turn") {
        verifyReservation();
        void refreshArchiveList();
      }
    };
    const storage = (event: StorageEvent) => {
      if (event.key === APP_SESSION_CHANGE_KEY) notify("session");
      if (event.key === archiveChangeKey) notify(event.newValue?.startsWith("turn:") ? "turn" : "archive");
    };
    const message = (event: MessageEvent) => notify(event.data);
    const resume = () => { verifyReservation(); void refreshArchiveList(); verifySession(); };
    const move = () => starter.current?.move();
    window.addEventListener("storage", storage);
    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("popstate", move);
    window.addEventListener("pagehide", move);
    channel?.addEventListener("message", message);
    resume();
    return () => {
      disposed = true;
      archiveListRead.current = null;
      channel?.close();
      window.removeEventListener("storage", storage);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("popstate", move);
      window.removeEventListener("pagehide", move);
    };
  // The active session snapshot is read from refs so late notifications can't act on a newer binding.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, showSamples]);
  useEffect(() => {
    const container = dialogue.current;
    if (!container) return;
    container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
  }, [history, voiceLines, loading]);
  useEffect(() => {
    if (!sourceOpen) return;
    const frame = requestAnimationFrame(() => {
      sourceCard.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [sourceOpen]);

  const fixedQuestionPending = useRef<PreviewTranscript | null>(null);
  async function acceptFixedQuestion(turn: Conversation, order: number) {
    const owner = previewTranscript.current;
    if (owner) {
      if (fixedQuestionPending.current === owner) return false;
      fixedQuestionPending.current = owner;
      try {
        const observed = await markTurnActivity(owner, [order]);
        if (previewTranscript.current !== owner || startingRef.current) return false;
        if (!observed) {
          owner.receipts.delete(order);
          setQuestion(turn.question);
          setNotice("질문을 보내지 못했어요. 입력한 내용은 남아 있으니 다시 보내 주세요.");
          return false;
        }
      } finally {
        if (fixedQuestionPending.current === owner) fixedQuestionPending.current = null;
      }
    }
    cancelAudio.current?.();
    setHistoryState(items => [...items, { ...turn, order, turnId: browserUuid() }]);
    setQuestion("");
    setSourceOpen(false);
    setNotice("");
    return true;
  }

  function ask(event: FormEvent) {
    event.preventDefault();
    const text = question.trim();
    if (!text || loading || starting || startingRef.current || fixedQuestionPending.current || sessionExpired || voiceBusy || activeRequest.current ||
        (previewSessions && !previewTranscript.current)) return;
    const index = historyRef.current.length;
    const order = nextOrder.current++;
    const fixedTurn = makeFixedTurn(text);
    if (fixedTurn) {
      void acceptFixedQuestion(fixedTurn, order);
      setFailNextAnswer(false);
      return;
    }
    setQuestion("");
    void requestAnswer(text, index, failNextAnswer, order);
    setFailNextAnswer(false);
  }

  async function requestAnswer(text: string, index: number, fail = false, newOrder?: number) {
    if (activeRequest.current || startingRef.current) return;
    cancelAudio.current?.();
    const controller = new AbortController();
    activeRequest.current = controller;
    const requestId = browserUuid();
    const cancellation = { requestId, sent: false };
    answerCancellation.current = cancellation;
    setAnswerPhase("waiting");
    setSourceOpen(false);
    setNotice("");
    const owner = previewTranscript.current;
    const session = binding.current;
    const previous = historyRef.current[index];
    const order = newOrder ?? previous?.order;
    const turnId = previous?.turnId ?? browserUuid();
    const pending: Conversation = { question: text, answer: null, status: "loading", order, requestId, turnId };
    const changedOrders = order === undefined ? [] : [order];
    const current = () => activeRequest.current === controller && !controller.signal.aborted && previewTranscript.current === owner;
    const finish = (result: Partial<Conversation>) => {
      answerCancellation.current = null;
      setAnswerPhase("saving");
      return setHistoryState(items => items.map(item => item.requestId === requestId ? { ...item, ...result } : item),
        result.status === "answered" ? changedOrders : []);
    };
    try {
      if (owner && !previous && order !== undefined) {
        const observed = await markTurnActivity(owner, [order]);
        if (!current()) return;
        if (!observed) {
          owner.receipts.delete(order);
          setQuestion(text);
          setNotice("질문을 보내지 못했어요. 입력한 내용은 남아 있으니 다시 보내 주세요.");
          return;
        }
      }
      // A retry still belongs to the original question and its deletion position.
      const write = setHistoryState(items => previous
        ? items.map((item, position) => position === index ? pending : item) : [...items, pending]);
      if (write && !await write) {
        if (current()) await finish({ status: "failed", error: { requestId, code: "UNAVAILABLE", message: "질문을 저장하지 못했어요. 저장 공간을 확인하고 다시 시도해 주세요.", retryable: true } });
        return;
      }
      if (!current()) return;
      const send = (contextIds?: string[]) => {
        cancellation.sent = true;
        return showSamples
          ? requestSampleTurn({ requestId, text }, { signal: controller.signal, fail })
          : requestTurn({ requestId, text }, controller.signal, session, contextIds);
      };
      const response = owner ? await new Promise<TurnResponse | undefined>((resolve, reject) => {
        // Dispatch with the context from the active read transaction. Once sent,
        // handle the reply immediately; its order is independent of IDB oncomplete.
        void readArchiveDeletionState((state, row) => {
          if (!current()) return;
          const archive = applyDeletionState(state);
          if (!current()) return;
          const access = transcriptArchiveAccess(owner, archive);
          const through = access.kind === "trim" ? access.through : undefined;
          if (access.kind === "expired" || (through !== undefined &&
              !turnSurvives(order === undefined ? undefined : owner.receipts.get(order)?.order, through))) return;
          resolve(send(previewContextAnswerIds(row?.turns ?? [], through)));
        }, owner.id).then(() => resolve(undefined), reject); // Settles an unsent question only.
      }) : await send();
      if (!response || !current()) return;
      if (response.status === "approved") {
        await finish({ answer: response.answer, status: "answered" });
      } else if (response.status === "failed") {
        await finish({ error: response, status: "failed" });
        if (current() && (response.code === "SESSION_EXPIRED" || (previewSessions && response.code === "REQUEST_CONFLICT"))) expireSession();
      } else if (response.status === "cancelled") {
        await finish({ status: "cancelled" });
      }
    } catch {
      if (current()) await finish({ status: "failed", error: { requestId, code: "UNAVAILABLE", message: "답변을 가져오지 못했어요. 다시 시도해 주세요.", retryable: true } });
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        answerCancellation.current = null;
        setAnswerPhase(null);
      }
    }
  }

  function cancelAnswer(notifyServer = true) {
    cancelAudio.current?.();
    const controller = activeRequest.current;
    const transcript = previewTranscript.current;
    const cancellation = answerCancellation.current;
    answerCancellation.current = null;
    if (notifyServer && controller && cancellation?.sent && !showSamples) {
      void cancelTurn(cancellation.requestId, binding.current).catch(() => {
        if (previewSessions && (!transcript || previewTranscript.current !== transcript)) return;
        setNotice("취소 확인에 실패했어요. 새 대화로 초기화할 수 있어요.");
      });
    }
    activeRequest.current = null;
    controller?.abort();
    setAnswerPhase(null);
    setHistoryState(items => items.some(item => item.status === "loading")
      ? items.map(item => item.status === "loading" ? { ...item, status: "cancelled" } : item) : items);
  }

  function retry(index: number) {
    const item = history[index];
    if (!item || item.status !== "failed" || item.error?.retryable === false || loading || starting || startingRef.current || sessionExpired ||
        (previewSessions && !previewTranscript.current)) return;
    requestAnswer(item.question, index);
  }

  function expireSession() {
    cancelAnswer();
    setAnswerPhase(null);
    setHistoryState((items) => items.map((item) => item.status === "loading" ? { ...item, status: "cancelled" } : item));
    setSessionExpired(true);
    setSourceOpen(false);
    setNotice("");
    setFailNextAnswer(false);
  }

  function archiveCurrentChat(expectedClearToken = chatClearToken.current): boolean {
    const currentHistory = historyRef.current;
    const currentVoiceLines = voiceLinesRef.current;
    if (!currentHistory.length && !currentVoiceLines.length) return true;
    try {
      const clearToken = window.localStorage.getItem(CHAT_CLEAR_EVENT_KEY);
      if (clearToken !== expectedClearToken) {
        // A different tab cleared history after this transcript began. Do not resurrect it.
        chatClearToken.current = clearToken;
        archiveId.current = null;
        setHistoryState([]);
        voiceLinesRef.current = [];
        setVoiceLines([]);
        nextOrder.current = 0;
        return true;
      }
      const id = archiveId.current ??= browserUuid();
      const turns = mergeConversationTurns(currentHistory, currentVoiceLines);
      const saved = saveChat(window.localStorage, {
        id, title: turns[0]?.question.slice(0, 40) ?? "음성 대화", savedAt: new Date().toISOString(), sample: showSamples, turns,
      }, { expectedClearToken });
      const latestClearToken = window.localStorage.getItem(CHAT_CLEAR_EVENT_KEY);
      if (latestClearToken !== expectedClearToken) {
        chatClearToken.current = latestClearToken;
        archiveId.current = null;
        setHistoryState([]);
        voiceLinesRef.current = [];
        setVoiceLines([]);
        nextOrder.current = 0;
      }
      setSavedChats(saved);
      setArchiveError("");
      return true;
    } catch {
      const message = "대화를 보관하지 못했어요. 브라우저 저장 공간과 설정을 확인해 주세요. 현재 대화는 유지됩니다.";
      setArchiveError(message);
      setNotice(message);
      return false;
    }
  }

  function clearPreviewTranscript() {
    previewTranscript.current = null;
    turnPublications.current.clear();
    setNotice(current => current === archiveConfirmationUnavailable ? "" : current);
    setVisibleOrders(null);
    cancelAnswer();
    stopFixedAnswerSpeech();
    void voiceStop.current?.();
    setHistoryState([]);
    voiceLinesRef.current = [];
    setVoiceLines([]);
    setVoiceRevision(value => value + 1);
    setVoiceBusy(false);
    focusAfterVoice.current = false;
    nextOrder.current = 0;
    setQuestion("");
    setSourceOpen(false);
    setQuestionMode("text");
    setResetOpen(false);
    setHomeConfirm(false);
  }

  function applyDeletionState(state: ArchiveDeletionState) {
    const previous = deletionState.current;
    if (previous) {
      if ((state.instanceId && retiredArchiveInstances.current.has(state.instanceId)) ||
          archiveObservationPredates(state, previous)) return previous;
      if (previous.instanceId && previous.instanceId !== state.instanceId) {
        // An older client can keep rows after initializing a replacement but cannot
        // provide a valid server deletion receipt until it allocates an order ID.
        if (!state.instanceId && (state.generation === previous.generation || state.pendingDeletions.some(receipt => receipt.serverPending))) return previous;
        retiredArchiveInstances.current.add(previous.instanceId);
      }
    }
    deletionState.current = state;
    if (archiveSnapshot.current && obsoleteArchiveSnapshot(archiveSnapshot.current)) {
      archiveSnapshot.current = null;
      setSavedChats([]);
      setSelectedChat(null);
      setArchiveListStatus("unavailable");
    }
    setDeletionsPending(state.pendingDeletions.length > 0);
    const active = previewTranscript.current;
    if (active) {
      const access = transcriptArchiveAccess(active, state);
      if (access.kind === "trim") applyTurnCutoff(active, access.through);
      if (access.kind === "expired") {
        clearPreviewTranscript();
        setSessionExpired(true);
      }
    }
    return state;
  }

  function transcriptArchiveAccess(transcript: PreviewTranscript, state: ArchiveDeletionState) {
    return archiveSessionBoundary(state, transcript.archiveGeneration, transcript.start, transcript.id, transcript.previousSessionId);
  }

  function obsoleteArchiveSnapshot(candidate: ArchiveDeletionState) {
    const latest = deletionState.current;
    return Boolean((candidate.instanceId && retiredArchiveInstances.current.has(candidate.instanceId)) ||
      (latest && archiveObservationPredates(candidate, latest) &&
        (candidate.instanceId !== latest.instanceId || candidate.generation !== latest.generation)));
  }

  function applyArchiveSnapshot(candidate: ArchiveSnapshot): ArchiveSnapshot {
    const previous = archiveSnapshot.current;
    const latestDeletionState = deletionState.current;
    if (obsoleteArchiveSnapshot(candidate)) {
      if (previous && latestDeletionState && previous.instanceId === latestDeletionState.instanceId &&
          previous.generation === latestDeletionState.generation) return previous;
      throw new Error("Browser archive changed after this snapshot was read");
    }
    // A newer read can display an older-format replacement under quota. A missing ID
    // within the same generation or a server cleanup without an ID is inconsistent.
    if (candidate.readOnlyWithoutInstance && latestDeletionState?.instanceId &&
        (candidate.generation === latestDeletionState.generation || candidate.pendingDeletions.some(receipt => receipt.serverPending))) {
      throw new Error("Browser archive identity has not been verified");
    }
    if (previous) {
      const sameArchive = candidate.instanceId === previous.instanceId &&
        (candidate.instanceId !== undefined || candidate.generation === previous.generation);
      if (sameArchive && candidate.revision < previous.revision) return previous;
      if (previous.instanceId && previous.instanceId !== candidate.instanceId) {
        if (!candidate.instanceId && previous.generation === candidate.generation) return previous;
        retiredArchiveInstances.current.add(previous.instanceId);
      }
    }
    archiveSnapshot.current = candidate;
    setSavedChats(candidate.chats);
    applyDeletionState(candidate);
    setSkippedArchiveRecords(candidate.skipped > 0);
    setSelectedChat(selected => selected && candidate.chats.find(chat => chat.id === selected.id) || null);
    const intent = deleteIntent.current;
    if (intent && intent.archiveGeneration !== candidate.generation) {
      deleteIntent.current = null;
      setDeleteConfirm(false);
      forgetDeleteClick(intent.id);
      if (!candidate.pendingDeletions.some(deletion => deletion.id === intent.id)) {
        setSelectedChat(null);
        setDeleteError(archiveAlreadyCleared);
      }
    }
    return candidate;
  }

  async function archivePreviewChat(transcript: PreviewTranscript | null): Promise<boolean> {
    if (!transcript) return true;
    const currentHistory = historyRef.current;
    const currentVoice = voiceLinesRef.current;
    if (!currentHistory.length && !currentVoice.length) return true;
    try {
      const before = archiveSnapshot.current;
      const state = await persistPreviewTranscript(transcript, currentHistory, currentVoice);
      if (!obsoleteArchiveSnapshot(state)) applyArchiveSnapshot(state);
      if (state.chats.some(chat => chat.id === transcript.id) && state.revision > (before?.revision ?? -1)) {
        notifyPreview("archive");
      }
      setArchiveError("");
      return true;
    } catch {
      const message = "대화를 보관하지 못했어요. 브라우저 저장 공간과 설정을 확인해 주세요. 현재 대화는 유지됩니다.";
      setArchiveError(message);
      setNotice(message);
      return false;
    }
  }

  function forgetDeleteClick(id: string) {
    storeDeletionPointer(id, true);
    setUnfinishedClick(current => current === id ? null : current);
  }

  function dismissDeleteIntent() {
    if (startingRef.current) return;
    const intent = deleteIntent.current;
    deleteIntent.current = null;
    setDeleteConfirm(false);
    setDeleteError("");
    if (intent) forgetDeleteClick(intent.id);
    if (intent?.confirmation) {
      // A reservation alone cannot delete records. A later successful clear also removes it.
      void abandonArchiveDeletion(intent.archiveGeneration, intent.id).catch(() => {});
    }
  }

  function closeSavedChats() {
    if (startingRef.current) return;
    dismissDeleteIntent();
    setHistoryOpen(false);
  }

  // A refresh temporarily removes unverified rows. Restore the same control only
  // if its record survived and the user has not moved focus elsewhere.
  useLayoutEffect(() => {
    if (archiveListStatus === "loading") return;
    const saved = archiveFocus.current;
    archiveFocus.current = null;
    if (!saved?.dialog.open || !historyOpen) return;
    const active = document.activeElement;
    const selector = `[data-archive-focus="${CSS.escape(saved.key)}"]`;
    if (active !== document.body && active !== saved.dialog &&
        !(active && saved.dialog.contains(active) && active.matches(`${selector}:disabled`))) return;

    const matches = saved.dialog.querySelectorAll<HTMLElement>(selector);
    const matchingControl = matches.length === 1 && !matches[0].matches(":disabled") ? matches[0] : null;
    const retryControl = saved.dialog.querySelector<HTMLElement>('[data-archive-focus="reload"]:not(:disabled)');
    const control = matchingControl ?? retryControl ?? saved.dialog.querySelector<HTMLElement>("[data-archive-fallback]");
    control?.focus({ preventScroll: true });
  }, [historyOpen, archiveListStatus]);

  async function refreshArchiveList() {
    const read = Symbol();
    archiveListRead.current = read;
    const publishWaiting = () => {
      for (const [channel, entry] of turnPublications.current) {
        if (entry.awaitingArchiveRead) publishTurn(channel, entry);
      }
    };
    const active = document.activeElement;
    const dialog = active?.closest<HTMLDialogElement>("dialog.history-drawer");
    if (dialog && active instanceof HTMLElement && active.dataset.archiveFocus) {
      archiveFocus.current = { dialog, key: active.dataset.archiveFocus };
    }
    setArchiveListStatus("loading");
    try {
      // A completed rows read can be delivered after a delete. Validate its
      // generation at publication, and acquire fresh rows once if the cutoff moved.
      for (let attempt = 0; attempt < 2; attempt++) {
        const rows = await readArchive();
        if (read !== archiveListRead.current) return;
        let accepted = false;
        await readArchiveDeletionState(current => {
          if (read !== archiveListRead.current) return;
          if (rows.generation !== current.generation || rows.instanceId !== current.instanceId) {
            applyDeletionState(current);
            return;
          }
          if (obsoleteArchiveSnapshot(rows)) return;
          applyArchiveSnapshot(rows);
          applyDeletionState(current);
          publishWaiting();
          setArchiveListStatus("ready");
          accepted = true;
        });
        if (accepted || read !== archiveListRead.current) return;
      }
      throw new Error("Archive changed during both list reads");
    } catch {
      if (read !== archiveListRead.current) return;
      setSelectedChat(null);
      setArchiveListStatus("unavailable");
      try {
        await readArchiveDeletionState(current => {
          if (read !== archiveListRead.current) return;
          applyDeletionState(current);
          publishWaiting();
        });
      } catch { /* Keep the last known receipt until storage can confirm completion. */ }
    }
  }

  function openSavedChats() {
    dismissDeleteIntent();
    setSelectedChat(null);
    setArchiveError("");
    setArchiveListError("");
    if (previewSessions) {
      setHistoryOpen(true);
      void refreshArchiveList();
      return;
    }
    try { setSavedChats(readSavedChats(window.localStorage)); }
    catch { setSavedChats([]); setArchiveListError("이 브라우저의 이전 대화를 읽지 못했어요."); }
    setHistoryOpen(true);
  }

  function confirmDeleteAll() {
    if (previewSessions) {
      const current = archiveSnapshot.current;
      if (!current) {
        setDeleteError("기록 목록을 먼저 불러온 뒤 다시 시도해 주세요.");
        return;
      }
      deleteIntent.current = { id: browserUuid(), archiveGeneration: current.generation, target: binding.current, targetStart: previewTranscript.current?.start };
    }
    setDeleteError("");
    setDeleteConfirm(true);
  }

  async function readCurrentDeletionState() {
    let state: ArchiveDeletionState;
    try {
      const snapshot = await readArchive();
      applyArchiveSnapshot(snapshot); // Also reconcile any cutoff this tab missed.
      state = snapshot;
    } catch {
      state = await readArchiveDeletionState();
    }
    const latest = applyDeletionState(state);
    // Another tab can publish a newer snapshot while this read is returning.
    // Within the same archive, use its current cleanup receipts.
    if (latest.instanceId !== state.instanceId || (!state.instanceId && latest.generation !== state.generation) ||
        (state.instanceId && retiredArchiveInstances.current.has(state.instanceId))) {
      throw new Error("Browser archive changed while checking cleanup");
    }
    return latest;
  }

  async function finishDeletion(receipts: ArchiveDeletion[], verifyBeforeDelete = false) {
    const uncertainMirrors = new Set<string>();
    for (const receipt of receipts) {
      if (receipt.serverPending && receipt.target) {
        try {
          await deletePreviewSession(receipt.target, { verifyBeforeDelete });
          await finishArchiveServerDeletion(receipt.id);
          notifyPreview("session");
        } catch { /* Keep the persisted receipt so a retry targets only this session. */ }
      }
      if (receipt.legacyPending) {
        try { await finishArchiveLegacyDeletion(receipt.id); }
        catch (error) {
          if (error instanceof LegacyArchiveMarkerUnverifiedError) uncertainMirrors.add(receipt.id);
        }
      }
    }
    const latest = await readCurrentDeletionState();
    notifyPreview("archive");
    const stillPending = latest.pendingDeletions.filter(({ id }) => receipts.some(receipt => receipt.id === id));
    if (stillPending.some(({ id, legacyPending }) => legacyPending && uncertainMirrors.has(id))) return "unverified";
    return stillPending.length ? "pending" : "done";
  }

  async function retryPreviewDeletion() {
    if (startingRef.current || finishingDeletionRef.current) return;
    const requestedIds = new Set(deletionState.current?.pendingDeletions.map(({ id }) => id));
    const originalClick = unfinishedClick;
    if (!requestedIds.size && !originalClick) return;
    finishingDeletionRef.current = true;
    setFinishingDeletion(true);
    try {
      let originalWasPersisted = originalClick !== null && requestedIds.has(originalClick);
      if (originalClick) {
        const reserved = await readReservedArchiveDeletion(originalClick);
        if (reserved) {
          const state = await beginArchiveDeletion(reserved.expectedGeneration, reserved.target, reserved.id, reserved.position, reserved.targetStart);
          applyArchiveSnapshot(state);
          if (state.deletion) {
            originalWasPersisted = true;
            notifyPreview("archive");
          }
        }
        requestedIds.add(originalClick);
        forgetDeleteClick(originalClick);
      }
      const current = await readCurrentDeletionState();
      const pending = current.pendingDeletions.filter(({ id }) => requestedIds.has(id));
      const originalIsMissing = originalClick !== null && !originalWasPersisted &&
        current.completedDeletionId !== originalClick &&
        !pending.some(({ id }) => id === originalClick);
      const result = await finishDeletion(pending, true);
      if (originalIsMissing) setNotice("저장된 삭제 요청을 찾지 못했어요. 이전 대화에서 기록을 확인해 주세요.");
      else if (result === "unverified") setNotice("이전 버전의 기록 사본이 언제 저장됐는지 확인할 수 없어 보존했어요.");
      else setNotice(result === "done" ? "대화 기록 삭제를 마쳤어요." : "삭제 정리가 아직 남아 있어요. 잠시 뒤 다시 시도해 주세요.");
    } catch {
      setNotice("삭제 상태를 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
    } finally {
      finishingDeletionRef.current = false;
      setFinishingDeletion(false);
    }
  }

  async function deletePreviewArchive() {
    const intent = deleteIntent.current;
    if (!intent || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setDeleting(true);
    setDeleteError("");
    let recordsDeleted = false;
    try {
      // Start shutting down capture independently of whether the archive transaction succeeds.
      stopFixedAnswerSpeech();
      if (questionMode === "voice") void voiceStop.current?.();
      storeDeletionPointer(intent.id);
      const confirmation = intent.confirmation ?? await reserveArchiveDeletion(intent.archiveGeneration, intent.target, intent.id, intent.targetStart);
      if (!confirmation) {
        // A background tab may miss the notification until it confirms the stale dialog.
        forgetDeleteClick(intent.id);
        setUnfinishedClick(null);
        deleteIntent.current = null;
        setDeleteConfirm(false);
        setSelectedChat(null);
        setDeleteError(archiveAlreadyCleared);
        await refreshArchiveList();
        return;
      }
      intent.confirmation = confirmation;
      const result = await beginArchiveDeletion(intent.archiveGeneration, intent.target, intent.id, intent.confirmation, intent.targetStart);
      forgetDeleteClick(intent.id);
      setUnfinishedClick(null);
      deleteIntent.current = null;
      setDeleteConfirm(false);
      applyArchiveSnapshot(result);
      if (!result.deletion) {
        setSelectedChat(null);
        setDeleteError(archiveAlreadyCleared);
        return;
      }
      recordsDeleted = true;
      notifyPreview("archive");
      // The committed archive clear already invalidated old turns. The receipt owns all remaining work.
      if (binding.current === intent.target) binding.current = null;
      setHistoryOpen(false);
      setStarted(false);
      setSessionExpired(false);
      setAutoListen(false);
      setSpeed(1);
      const completion = await finishDeletion([result.deletion]);
      if (completion === "unverified") setNotice("기록을 삭제했어요. 이전 버전의 사본은 저장 시점을 확인할 수 없어 보존했어요.");
      else setNotice(completion === "done" ? "모든 대화 기록을 삭제했어요." : "기록을 삭제했어요. 남은 정리는 ‘삭제 마무리’에서 다시 시도할 수 있어요.");
    } catch {
      if (recordsDeleted) setNotice("기록을 삭제했어요. 남은 정리는 ‘삭제 마무리’에서 다시 시도할 수 있어요.");
      else if (deleteIntent.current === intent) {
        if (intent.confirmation) setUnfinishedClick(intent.id);
        setDeleteError("삭제를 완료하지 못했어요. 저장 상태를 확인하고 다시 시도해 주세요.");
      }
    } finally {
      startingRef.current = false;
      setStarting(false);
      setDeleting(false);
    }
  }

  function readSessionChangeMarker(): string | null {
    try { return window.localStorage.getItem(APP_SESSION_CHANGE_KEY); } catch { return null; }
  }

  async function deleteAllChats() {
    if (previewSessions) {
      await deletePreviewArchive();
      return;
    }
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setDeleting(true);
    setDeleteError("");
    const sessionToDelete = sessionIdRef.current;
    const sessionMarkerBeforeDelete = readSessionChangeMarker();
    try {
      stopFixedAnswerSpeech();
      await voiceStop.current?.();
      // Marker + records are removed together; if storage is full the marker is retried after space is freed.
      let storageCleared = false;
      try {
        chatClearToken.current = clearAllSavedChats(window.localStorage, browserUuid());
        storageCleared = true;
        setArchiveListError("");
      } catch {
        // Even if localStorage is full, still revoke the server session below.
      }
      cancelAudio.current?.();
      const controller = activeRequest.current;
      activeRequest.current = null;
      controller?.abort();
      answerCancellation.current = null;
      archiveId.current = null;
      setSavedChats([]);
      setSelectedChat(null);
      setHistoryState([]);
      voiceLinesRef.current = [];
      nextOrder.current = 0;
      setVoiceLines([]);
      setQuestionMode("text");
      setVoiceRevision((value) => value + 1);
      setQuestion("");
      setAnswerPhase(null);
      setSourceOpen(false);
      setResetOpen(false);
      setSessionExpired(false);
      setFailNextAnswer(false);
      setAutoListen(false);
      setSpeed(1);
      setNotice("");
      // The marker skips a known replacement. The server also checks the ID if
      // the new cookie arrived before the replacement tab could write its marker.
      const sessionChanged = readSessionChangeMarker() !== sessionMarkerBeforeDelete;
      if (sessionToDelete && !sessionChanged) {
        try { await deleteChatSession(sessionToDelete); }
        catch {
          setDeleteError(storageCleared
            ? "브라우저 기록은 삭제했지만 서버 세션 정리에 실패했어요. 전체 삭제를 다시 시도해 주세요."
            : "기록을 삭제하지 못했어요. 브라우저 저장 공간 설정을 확인하고 다시 시도해 주세요.");
          return;
        }
      }
      if (!storageCleared) {
        setDeleteError("기록을 삭제하지 못했어요. 브라우저 저장 공간 설정을 확인하고 다시 시도해 주세요.");
        return;
      }
      sessionIdRef.current = null;
      setDeleteConfirm(false);
      setHistoryOpen(false);
      setStarted(false);
      setNotice("모든 대화 기록을 삭제했어요.");
    } catch {
      setDeleteError("기록을 삭제하지 못했어요. 브라우저 저장 공간 설정을 확인하고 다시 시도해 주세요.");
    } finally {
      startingRef.current = false;
      setStarting(false);
      setDeleting(false);
    }
  }

  function notifySessionChange() {
    // Tab coordination is best effort; storage quota must not undo an API success.
    try { window.localStorage.setItem(APP_SESSION_CHANGE_KEY, browserUuid()); }
    catch { /* Local storage may be unavailable; the active API session still works. */ }
  }

  async function startServerSession() {
    const attempt = startAttempt.current ??= newChatStartAttempt();
    storePendingChatStart(attempt);
    const session = await createChatSession(attempt).catch(error => {
      if (!(error instanceof ChatTransportError)) {
        startAttempt.current = null;
        storePendingChatStart(null);
      }
      throw error;
    });
    startAttempt.current = null;
    storePendingChatStart(null);
    sessionIdRef.current = session.sessionId;
    setIntro(session.intro);
    setRecommended(session.suggestedQuestions);
    notifySessionChange();
  }

  async function reset() {
    if (previewSessions) {
      await transitionPreview("reset");
      return;
    }
    if (startingRef.current) return;
    const generation = clearGeneration.current;
    const expectedClearToken = chatClearToken.current;
    stopFixedAnswerSpeech();
    if (voiceStop.current) await voiceStop.current();
    if (clearGeneration.current !== generation) return;
    if (!archiveCurrentChat(expectedClearToken)) return;
    startingRef.current = true;
    setStarting(true);
    cancelAnswer();
    try {
      if (!showSamples) await startServerSession();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "새 대화를 시작하지 못했어요.");
      setResetOpen(false);
      setSessionExpired(true);
      return;
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
    setQuestion("");
    setHistoryState([]); setAnswerPhase(null); setSourceOpen(false);
    voiceLinesRef.current = []; nextOrder.current = 0;
    setVoiceLines([]); setVoiceRevision((value) => value + 1); setQuestionMode("text");
    archiveId.current = null;
    setResetOpen(false); setNotice("");
    setHistoryOpen(false); setSessionExpired(false); setFailNextAnswer(false);
    setAutoListen(false); setSpeed(1);
  }

  async function startChat() {
    const sample = process.env.NODE_ENV === "development" && new URLSearchParams(window.location.search).get("sample") === "1";
    if (previewSessions) {
      await transitionPreview("start", sample);
      return;
    }
    if (startingRef.current) return;
    // Returning home already archives the conversation before showing this button.
    startingRef.current = true; setStarting(true); setNotice("");
    try {
      if (!sample) await startServerSession();
      setHistoryState([]);
      voiceLinesRef.current = []; nextOrder.current = 0;
      setVoiceLines([]);
      setQuestionMode("text");
      setVoiceRevision((value) => value + 1);
      archiveId.current = null;
      setQuestion("");
      setSessionExpired(false);
      setSourceOpen(false);
      setShowSamples(sample); setStarted(true);
    } catch (error) { setNotice(error instanceof Error ? error.message : "대화를 시작하지 못했어요."); }
    finally { startingRef.current = false; setStarting(false); }
  }

  function requestHome() {
    if (starting || startingRef.current) return;
    if (started || history.length || voiceLines.length) setHomeConfirm(true);
    else void returnHome();
  }

  async function transitionPreview(destination: "start" | "home" | "reset", sample = showSamples) {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    const activeStarter = starter.current ??= createPreviewStarter();
    const entry = activeStarter.capture();
    const expected = destination === "reset" && !sessionExpired ? binding.current ?? undefined : undefined;
    const previous = previewTranscript.current;
    let archive: Awaited<ReturnType<typeof prepareArchiveForStart>> | undefined;
    const archiveFailure = () => new Error("대화 기록을 읽지 못했어요. 저장 공간과 설정을 확인한 뒤 다시 시도해 주세요.");
    try {
      setNotice("");
      const attempt = destination !== "home" && !sample ? await activeStarter.begin(entry, { expected }) : null;
      if (destination === "home") {
        stopFixedAnswerSpeech();
        await voiceStop.current?.();
        activeStarter.assertEntry(entry);
        cancelAnswer();
        if (previewTranscript.current === previous && !await archivePreviewChat(previous)) return;
        activeStarter.assertEntry(entry);
        clearPreviewTranscript();
        binding.current = null;
        setHistoryOpen(false);
        setSessionExpired(false);
        setStarted(false);
        return;
      }

      const checkedArchive = await prepareArchiveForStart().catch(() => { throw archiveFailure(); });
      archive = checkedArchive;
      activeStarter.assertEntry(entry);
      // Archive the current transcript while its answer and microphone are still live.
      if (destination === "reset" && previewTranscript.current === previous && !await archivePreviewChat(previous)) return;
      activeStarter.assertEntry(entry);
      const planned = attempt ? await activeStarter.prepare(entry, attempt) : null;
      const existingStart = planned?.status === "created";
      const cleared = () => {
        if (attempt) activeStarter.settle(entry);
        return new Error("다른 탭에서 대화 기록을 삭제했어요. 새 대화를 다시 시작해 주세요.");
      };
      // An accepted retry must use its saved position. Never create a new receipt for an old commit.
      let start = await (existingStart ? checkedArchive.existing(planned.sessionId) : checkedArchive.reserve(planned?.sessionId))
        .catch(() => { throw archiveFailure(); });
      let currentArchive = await checkedArchive.read().catch(() => { throw archiveFailure(); });
      activeStarter.assertEntry(entry);
      if (!start?.archiveGeneration || (!existingStart && !archiveAccepts(currentArchive, start.archiveGeneration, start.position))) throw cleared();
      const next = attempt && planned
        ? planned.status === "created" ? planned : await activeStarter.commit(entry, attempt, planned.sessionId)
        : null;
      if (destination === "reset" && previous && previewTranscript.current === previous) {
        previewVoiceFrozen.current = true;
        stopFixedAnswerSpeech();
        void voiceStop.current?.();
        cancelAnswer(!next);
        if (!await archivePreviewChat(previous)) {
          throw new Error("마지막 문답을 보관하지 못했어요. 저장 공간을 확인한 뒤 새 대화를 다시 시작해 주세요.");
        }
        activeStarter.assertEntry(entry);
      }
      if (next && attempt) {
        let ready = false;
        for (let check = 0; check < 3; check += 1) {
          const changes = previewChanges.current;
          await activeStarter.confirm(entry, attempt, next);
          if (previewChanges.current !== changes) continue;
          const latest = await checkedArchive.read().catch(() => { throw archiveFailure(); });
          // Allocate the publishable position after the server check. A clear reserved
          // while the response was delayed must precede the new transcript.
          const confirmed = await checkedArchive.finalize(next.sessionId, attempt.previousSessionId).catch(() => { throw archiveFailure(); });
          activeStarter.assertEntry(entry);
          if (!confirmed?.archiveGeneration) throw cleared();
          if (previewChanges.current !== changes) continue;
          currentArchive = applyArchiveSnapshot(latest);
          if (!archiveAccepts(currentArchive, confirmed.archiveGeneration, confirmed.position)) continue;
          start = confirmed;
          ready = true;
          break;
        }
        if (!ready) throw new Error("대화 상태가 바뀌고 있어요. 잠시 뒤 다시 시도해 주세요.");
        activeStarter.settle(entry);
      } else {
        currentArchive = applyArchiveSnapshot(currentArchive);
        if (!start.archiveGeneration || !archiveAccepts(currentArchive, start.archiveGeneration, start.position)) throw cleared();
      }
      if (!start.archiveGeneration) throw archiveFailure();
      clearPreviewTranscript();
      previewTranscript.current = {
        id: next?.sessionId ?? browserUuid(), archiveGeneration: start.archiveGeneration, start: start.position,
        previousSessionId: attempt?.previousSessionId, sample, receipts: new Map(),
      };
      binding.current = next ? { generation: next.generation, sessionId: next.sessionId } : null;
      setIntro(next?.intro ?? welcome);
      setRecommended(next?.suggestedQuestions ?? suggestions);
      setShowSamples(sample);
      setHistoryOpen(false);
      setSessionExpired(false);
      setFailNextAnswer(false);
      setAutoListen(false);
      setSpeed(1);
      setStarted(true);
      if (next) notifyPreview("session");
    } catch (error) {
      if (isPreviewUpdateRequired(error)) {
        setResetOpen(false);
        setPreviewUpdateMessage(error.message);
        return;
      }
      setNotice(error instanceof Error ? error.message : "새 대화를 시작하지 못했어요.");
      if (destination === "reset") {
        setResetOpen(false);
        const target = binding.current;
        if (target && !sessionExpired) {
          void activeStarter.observe().then(current => {
            if (binding.current === target &&
                (current.generation !== target.generation || current.session?.sessionId !== target.sessionId)) expireSession();
          }).catch(error => {
            if (binding.current === target && isPreviewSessionExpired(error)) expireSession();
          });
        }
      }
    } finally {
      previewVoiceFrozen.current = false;
      archive?.close();
      startingRef.current = false;
      setStarting(false);
    }
  }

  async function returnHome() {
    if (previewSessions) {
      await transitionPreview("home");
      return;
    }
    const generation = clearGeneration.current;
    const expectedClearToken = chatClearToken.current;
    stopFixedAnswerSpeech();
    if (voiceStop.current) await voiceStop.current();
    if (clearGeneration.current !== generation) return;
    if (!archiveCurrentChat(expectedClearToken)) return;
    cancelAnswer();
    setHomeConfirm(false);
    setStarted(false);
    setQuestionMode("text");
  }

  async function changeQuestionMode(next: "text" | "voice") {
    if (!voiceModeEnabled || next === questionMode || loading || starting) return;
    const owner = previewTranscript.current;
    cancelAudio.current?.();
    if (next === "text") stopFixedAnswerSpeech();
    if (questionMode === "voice") await voiceStop.current?.();
    if (previewSessions && previewTranscript.current !== owner) return;
    setQuestionMode(next);
  }

  // #149: on short phones the title scrolls away while the student reaches the voice button.
  const voiceTurnShown = started && voiceModeEnabled && Boolean(VOICE_TURN[voicePhase]);
  useEffect(() => {
    const element = voiceTurnRef.current;
    if (!voiceTurnShown || !element || typeof IntersectionObserver === "undefined") { setVoiceTurnHidden(false); return; }
    const observer = new IntersectionObserver(([entry]) => setVoiceTurnHidden(!entry.isIntersecting));
    observer.observe(element);
    return () => observer.disconnect();
  }, [voiceTurnShown]);

  // #149: one click switches to voice mode and starts the conversation (mic permission is requested here).
  function startVoiceConversation() {
    if (!voiceModeEnabled || loading || starting || sessionExpired || !canStartVoice(voicePhase)) return;
    cancelAudio.current?.();
    stopFixedAnswerSpeech();
    setQuestionMode("voice");
    voiceStart.current?.();
  }

  async function selectQuestion(text: string) {
    if (startingRef.current || (previewSessions && !previewTranscript.current)) return;
    const owner = previewTranscript.current;
    if (questionMode === "voice") {
      const fixedTurn = makeFixedTurn(text);
      if (fixedTurn) {
        const closing = voiceStop.current?.();
        if (await acceptFixedQuestion(fixedTurn, nextOrder.current++)) readFixedAnswerAloud(fixedTurn.answer?.text ?? "");
        await closing;
        return;
      }
      await changeQuestionMode("text");
    }
    if (previewSessions && previewTranscript.current !== owner) return;
    setQuestion(text);
    input.current?.focus();
  }

  function readFixedAnswerAloud(text: string) {
    if (typeof window === "undefined" || !window.speechSynthesis || typeof SpeechSynthesisUtterance === "undefined") return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "ko-KR";
    fixedSpeech.current = utterance;
    utterance.onend = () => { if (fixedSpeech.current === utterance) fixedSpeech.current = null; };
    utterance.onerror = () => { if (fixedSpeech.current === utterance) fixedSpeech.current = null; };
    window.speechSynthesis.speak(utterance);
  }

  function stopFixedAnswerSpeech() {
    if (!fixedSpeech.current || typeof window === "undefined") return;
    window.speechSynthesis?.cancel();
    fixedSpeech.current = null;
  }

  function handleQuestionKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  const header = <header className="site-header">
    <button className="brand" aria-label="세종톡 소개 화면" disabled={starting} onClick={requestHome}>
      <Image src={appPath("/images/logo-sejongtalk.png")} alt="세종톡" width={1928} height={815} sizes="140px" preload />
    </button>
    <nav aria-label="대화 설정">
      <label className="auto-listen"><input type="checkbox" role="switch" checked={autoListen} onChange={(event) => setAutoListen(event.target.checked)} /><span className="switch-track" aria-hidden="true" /><span>자동 듣기</span></label>
      {(deletionsPending || unfinishedClick) && <button type="button" className="outline-button" disabled={starting || finishingDeletion} onClick={retryPreviewDeletion}>삭제 마무리</button>}
      {started && <><span className="nav-divider" /><button className="outline-button history-trigger" disabled={starting} onClick={openSavedChats}><Icon name="clock" /><span>이전 대화</span><Icon name="chevron" /></button><button className="primary-button new-chat" disabled={starting} onClick={() => setResetOpen(true)}><Icon name="plus" /><span>새 대화</span></button></>}
    </nav>
  </header>;

  const voiceTranscript = previewTranscript.current;
  const ownsVoiceCallback = () => !previewSessions || (voiceTranscript && previewTranscript.current === voiceTranscript);
  const expireVoiceSession = () => { if (ownsVoiceCallback()) expireSession(); };
  const changeVoiceBusy = (busy: boolean) => { if (ownsVoiceCallback()) setVoiceBusy(busy); };
  const receiveVoiceQuestion = (text: string) => {
    if (!ownsVoiceCallback()) return;
    setQuestion(text.slice(0, 500));
    focusAfterVoice.current = true;
  };
  const voiceAvailable = showSamples || voiceConfigured;
  const voiceTurn = VOICE_TURN[voicePhase];
  const voiceLive = voicePhase === "listening" || voicePhase === "thinking" || voicePhase === "speaking";
  const voiceButton = voiceLive
    ? { icon: "end" as const, label: "대화 종료", className: "danger-button", disabled: false }
    : voicePhase === "requestingMic" || voicePhase === "connecting" || voicePhase === "ending"
      ? { icon: "connecting" as const, label: VOICE_PENDING_LABEL[voicePhase], className: "pending-button", disabled: true }
      : { icon: "start" as const, label: "음성 대화 시작", className: "primary-button", disabled: !voiceAvailable || loading || starting || sessionExpired || (previewSessions && deleting) };
  const orderedTranscript = [
    ...history.map((item, index) => ({ kind: "turn" as const, order: item.order ?? index, item, index })),
    ...voiceLines.map((line, index) => ({ kind: "voice" as const, order: line.order, line, index })),
  ].filter(entry => !visibleOrders || visibleOrders.has(entry.order))
    .sort((a, b) => a.order - b.order);
  const lastVisibleTurn = orderedTranscript.findLast(entry => entry.kind === "turn");
  // The pending question can disappear while its request is still cancellable.
  useLayoutEffect(() => {
    const previous = focusedCancelButton.current;
    if (!previous || previous.isConnected) return;
    if (!started || starting || sessionExpired || document.activeElement !== document.body) {
      focusedCancelButton.current = null;
      return;
    }
    const target = cancelButton.current ?? input.current;
    if (!target || target.disabled) return;
    focusedCancelButton.current = null;
    target.focus({ preventScroll: true });
  });
  const cancellableAnswer = answerCancellation.current;
  const answerProgress = <div className="answer-bubble" role="status" aria-live="polite" aria-atomic="true">
    <p>{answerPhase === "saving" ? "문답을 정리하고 있단다." : <>잠시만 기다려 주겠느냐?<br />답변을 준비하고 있단다.</>}</p>
    <span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>
    {answerPhase === "waiting" && <button ref={cancelButton} type="button" className="outline-button"
      onFocus={event => { focusedCancelButton.current = event.currentTarget; }}
      onBlur={event => { if (event.relatedTarget) focusedCancelButton.current = null; }}
      onClick={() => {
        if (cancellableAnswer && answerCancellation.current === cancellableAnswer) {
          focusedCancelButton.current = cancelButton.current;
          cancelAnswer();
        }
      }}>답변 취소</button>}
  </div>;
  const previewUpdateDialog = previewUpdateMessage && (
    <Overlay titleId="preview-update-title" className="reset-modal" onClose={() => {}} dismissible={false}>
      <h2 id="preview-update-title">테스트 버전이 바뀌었어요</h2>
      <p>{previewUpdateMessage}</p>
      <div className="modal-actions single-action">
        <button className="primary-button" onClick={() => window.location.reload()}>새로고침</button>
      </div>
    </Overlay>
  );

  const archiveDrawer = historyOpen && (
    <Overlay titleId="history-title" className="history-drawer" onClose={closeSavedChats}>
      <header><h2 id="history-title">이전 대화</h2><button className="outline-button" data-archive-fallback onClick={closeSavedChats}><Icon name="close" />닫기</button></header>
      <p className="drawer-description">{previewSessions ? "질문과 답변이 자동으로 보관돼요." : "새 대화 전에 보관한 기록이에요."} 이 브라우저에 최근 30개까지 저장되며, 읽기만 할 수 있어요.</p>
      {started && <div className="history-delete">
        {deleteConfirm ? <div role="group" aria-label="모든 대화 기록 삭제 확인">
          <strong>모든 대화 기록을 삭제할까요?</strong>
          <p>보관된 기록과 현재 대화를 지우고 진행 중인 답변을 멈춰요. 삭제한 기록은 되돌릴 수 없어요.</p>
          <div className="recovery-actions"><button className="outline-button" disabled={deleting} onClick={dismissDeleteIntent}>취소</button><button className="primary-button" disabled={deleting || starting} onClick={deleteAllChats}>{deleting ? "삭제 중…" : "모두 삭제하기"}</button></div>
        </div> : <button className="outline-button" data-archive-focus="delete-all" disabled={starting || archiveListStatus !== "ready"} onClick={confirmDeleteAll}>모든 대화 기록 삭제</button>}
      </div>}
      {(deleteError || archiveListError || archiveError) && <p role="alert">{deleteError || archiveListError || archiveError}</p>}
      {!deleteError && !archiveError && skippedArchiveRecords && archiveListStatus === "ready" && <p role="status">읽을 수 없는 기록을 제외하고 표시했어요.</p>}
      {archiveListStatus === "loading" ? <p role="status">이전 대화를 불러오는 중이에요.</p> :
        archiveListStatus === "unavailable" ? <div><p role="alert">이전 대화 목록을 불러오지 못했어요.</p><button className="outline-button" data-archive-focus="reload" onClick={() => void refreshArchiveList()}>목록 다시 불러오기</button></div> :
        selectedChat ? <>
        <button className="outline-button" data-archive-focus={`back:${selectedChat.id}`} onClick={() => setSelectedChat(null)}>목록으로</button>
        <h3>{selectedChat.title}</h3>
        <p className="drawer-description">{new Date(selectedChat.savedAt).toLocaleString("ko-KR")}{selectedChat.sample ? " · 예시 대화" : ""}</p>
        <div className="history-list">{selectedChat.turns.map((item, index) => <article key={index}>
          <div className="history-message"><Avatar student /><div><strong>나</strong><p>{item.question}</p></div></div>
          <div className="history-message"><Avatar /><div><strong>세종대왕</strong><p>{getHistoryAnswer(item)}</p>
            {!!item.answer?.sources.length && <ul>{item.answer.sources.map((source) => <li key={source.id}><strong>{source.title}</strong><span> · {source.institution} </span>{/^https?:\/\//i.test(source.url) && <a data-archive-focus={JSON.stringify([selectedChat.id, item.turnId ?? item.answer?.answerId ?? item.question, source.id])} href={source.url} target="_blank" rel="noopener noreferrer">원문 보기</a>}</li>)}</ul>}
          </div></div>
        </article>)}</div>
      </> : savedChats.length === 0 ? !archiveListError && <div className="empty-history"><ChatIcon /><strong>보관된 대화가 없어요</strong><p>{previewSessions ? "질문을 나누면 이곳에 대화가 보관돼요." : "질문을 나눈 뒤 새 대화를 시작하면 여기에 보관돼요."}</p></div> :
        <div className="saved-chat-list">{savedChats.map((chat) => <button key={chat.id} data-archive-focus={`row:${chat.id}`} onClick={() => setSelectedChat(chat)}><strong>{chat.title}</strong><span>{new Date(chat.savedAt).toLocaleString("ko-KR")}</span><small>{chat.turns.length}개 질문{chat.sample ? " · 예시 대화" : ""}</small></button>)}</div>}
    </Overlay>
  );

  if (!started) return <main className="sejong-app intro-page">
    {header}
    <section className="intro-hero">
      <Scene intro />
      <div className="intro-copy">
        <p className="eyebrow"><ChatIcon />역사 속 인물과 나누는 대화</p>
        <h1>세종대왕과<br /><em>이야기</em>해 볼까요?</h1>
        <p className="intro-description">한글부터 옛날 생활까지,<br />궁금한 것을 글로 쓰거나 말로 물어보세요.</p>
        <button className="primary-button start-button" disabled={starting || checkingPreviewSession} onClick={startChat}>세종대왕 만나기 <Icon name="arrow" /></button>
        {previewSessions && <button className="outline-button intro-history-trigger" disabled={starting} onClick={openSavedChats}><Icon name="clock" />이전 대화</button>}
        {notice && <p role="alert">{notice}</p>}<p className="ai-notice">역사 자료를 바탕으로 재구성한 AI예요.<br />실제 세종대왕이 남긴 말과는 다를 수 있어요.</p>
      </div>
    </section>
    <section className="how-to" aria-labelledby="how-to-title">
      <div className="how-to-heading"><span>우리들의 역사교실</span><h2 id="how-to-title">이렇게 이야기해요</h2></div>
      <ol><li><b>1</b><div><strong>궁금한 것을 물어요</strong><p>추천 질문을 고르거나 직접 작성해요.</p></div></li><li><b>2</b><div><strong>답변과 출처를 살펴요</strong><p>쉬운 설명으로 역사를 알아가요.</p></div></li><li><b>3</b><div><strong>이야기를 이어가요</strong><p>더 궁금해진 것을 자유롭게 물어봐요.</p></div></li></ol>
    </section>
    {archiveDrawer}
    {previewUpdateDialog}
  </main>;

  return <main className="sejong-app chat-page">
    {header}
    <section className="chat-workspace">
      <Scene />
      <div className="conversation-panel">
        <section className="conversation-card" aria-labelledby="conversation-title">
          <div className="conversation-heading"><h1 id="conversation-title"><ChatIcon />세종대왕과 이야기하기</h1>{voiceModeEnabled && <p ref={voiceTurnRef} className={`voice-turn${voiceTurn ? ` voice-turn-${voicePhase}` : ""}`} role="status">{voiceTurn && <><VoiceIcon name={voicePhase as "listening" | "thinking" | "speaking"} />{voiceTurn}</>}</p>}{showSamples && <span className="sample-badge">예시 대화</span>}</div>
          <div className="dialogue" ref={dialogue}>
            <div className="message sejong-message"><Avatar /><div className="answer-content">
              <strong className="speaker-name">세종대왕</strong>
              <div className="answer-bubble"><p>{intro}</p></div>
            </div></div>
            {orderedTranscript.map((entry) => {
              if (entry.kind === "voice") {
                const { line, index } = entry;
                return <div className={`message ${line.role === "user" ? "student-message" : "sejong-message"}`} key={`voice-${index}`}>
                  {line.role === "agent" && <Avatar />}
                  <div className="min-w-0"><strong className="speaker-name">{line.role === "user" ? "나 · 음성" : "세종대왕 · 음성"}</strong><div className="answer-bubble"><p>{line.text}</p></div></div>
                  {line.role === "user" && <Avatar student />}
                </div>;
              }
              const { item, index } = entry;
              return <div className="conversation-turn" key={item.turnId ?? `${item.question}-${index}`}>
              <div className="message student-message"><div><span className="sr-only">나의 질문</span><p>{item.question}</p></div><Avatar student /></div>
              <div className="message sejong-message"><Avatar /><div className="answer-content">
                <strong className="speaker-name">세종대왕</strong>
                {item.status === "answered" && <div className="answer-bubble"><p>{item.answer?.text}</p></div>}
                {item.status === "loading" && loading && answerProgress}
                {item.status === "failed" && <div className="answer-bubble error-bubble" role="alert"><p>{item.error?.message ?? "답변을 가져오지 못했어요. 다시 시도해 주세요."}</p><div className="recovery-actions"><button className="primary-button" disabled={loading || starting || sessionExpired || item.error?.retryable === false} onClick={() => retry(index)}>다시 시도</button><button className="outline-button" disabled={loading || starting || sessionExpired} onClick={() => selectQuestion(item.question)}>질문 수정하기</button></div></div>}
                {item.status === "cancelled" && <div className="answer-bubble cancelled-bubble"><p>답변 준비를 멈췄어요.</p></div>}
                {item.status === "answered" && entry === lastVisibleTurn && !loading && !sessionExpired && <>
                {!item.fixed && <div className="answer-actions">{!showSamples && item.answer?.answerId ? <ChatAnswerAudio key={item.answer.answerId} answerId={item.answer.answerId} binding={binding.current} speed={speed} autoPlay={autoListen} disabled={voiceBusy || sessionExpired || (!previewSessions && starting) || (voiceModeEnabled && questionMode === "voice")} startBlocked={previewSessions && starting} cancelRef={cancelAudio} onSessionExpired={expireVoiceSession} icon={<Icon name="speaker" />} /> : <button className="primary-button listen-button" onClick={() => setNotice("예시 대화에서는 답변 듣기를 사용할 수 없어요.")}><Icon name="speaker" />답변 듣기</button>}<div className="speed-control"><span id="speed-label">재생 속도</span><div role="group" aria-labelledby="speed-label">{[0.8, 1, 1.2].map((value) => <button key={value} aria-pressed={speed === value} onClick={() => setSpeed(value)}>{value}배</button>)}</div></div></div>}
                <div className="source-card" ref={sourceCard}><button className="source-toggle" aria-expanded={sourceOpen} aria-controls="answer-sources" onClick={() => setSourceOpen(!sourceOpen)}><Icon name="document" /><span>이 이야기의 출처 보기</span><Icon name="chevron" /></button>{sourceOpen && <div id="answer-sources">{item.answer?.sources.length ? <ul>{item.answer.sources.map((source) => <li key={source.id}><strong>{source.title}</strong><p>{source.institution}</p>{/^https?:\/\//i.test(source.url) && <a href={source.url} target="_blank" rel="noopener noreferrer">원문 보기</a>}</li>)}</ul> : <p>이 답변에는 연결된 출처가 없어요.</p>}</div>}</div>
                </>}
              </div></div>
            </div>;
            })}
            {loading && !orderedTranscript.some(entry => entry.kind === "turn" && entry.item.status === "loading") && answerProgress}
          </div>
          {notice && <div className="service-notice" role="status"><Icon name="info" /><p>{notice}</p><button aria-label="안내 닫기" onClick={() => setNotice("")}><Icon name="close" /></button></div>}
        </section>
        <section className="question-area" aria-label="질문 작성">
          <h2>이런 질문은 어때요?</h2>
          <div className="suggestions">{recommended.map((item) => <button key={item} disabled={loading || starting || sessionExpired} onClick={() => selectQuestion(item)}>{item}</button>)}</div>
          {voiceTurn && voiceTurnHidden && <p className={`voice-turn voice-turn-mirror voice-turn-${voicePhase}`} aria-hidden="true"><VoiceIcon name={voicePhase as "listening" | "thinking" | "speaking"} />{voiceTurn}</p>}
          {voiceModeEnabled && <div className="question-mode" role="group" aria-label="질문 방식">
            <button type="button" className={`voice-control-button ${voiceButton.className}`} disabled={voiceButton.disabled} onClick={() => voiceLive ? void voiceStop.current?.() : startVoiceConversation()}><VoiceIcon name={voiceButton.icon} /><span>{voiceButton.label}</span></button>
            <button type="button" className={questionMode === "text" ? "primary-button" : "outline-button"} aria-pressed={questionMode === "text"} onClick={() => void changeQuestionMode("text")}><Icon name="document" /><span>글로 질문</span></button>
          </div>}
          {voiceModeEnabled && !voiceAvailable && <p className="voice-unavailable">음성 대화를 사용할 수 없어요. 음성 서비스 설정을 확인해 주세요.</p>}
          <form className="composer" onSubmit={ask} hidden={questionMode === "voice"}>
            <div className="composer-label"><label htmlFor="question">이어서 궁금한 점을 물어보세요</label><small>{question.length} / 500</small></div>
            <div className={`composer-controls ${voiceModeEnabled ? "text-mode-controls" : ""}`}><textarea ref={input} id="question" value={question} onChange={(event) => setQuestion(event.target.value)} onKeyDown={handleQuestionKeyDown} maxLength={500} rows={2} placeholder={sessionExpired ? "새 대화를 시작해 주세요." : "세종대왕에게 궁금한 것을 물어보세요."} disabled={loading || starting || sessionExpired || voiceBusy} />{!voiceModeEnabled && (showSamples ? <button type="button" className="outline-button mic-button" disabled={loading || starting || sessionExpired} onClick={() => setNotice("예시 대화에서는 음성 질문을 사용할 수 없어요. 글로 입력해 주세요.")}><Icon name="mic" /><span>말로 질문</span></button> : <ChatVoiceButton icon={<Icon name="mic" />} binding={binding.current} draft={question} disabled={loading || sessionExpired || (!previewSessions && starting)} startBlocked={previewSessions && starting} onBeforeRecording={() => cancelAudio.current?.()} onBusyChange={changeVoiceBusy} onSessionExpired={expireVoiceSession} onTranscript={receiveVoiceQuestion} />)}<button className="primary-button send-button" disabled={!question.trim() || loading || starting || sessionExpired || voiceBusy}><Icon name="send" /><span>{loading ? "답변 준비 중" : "질문 보내기"}</span></button></div>
          </form>
          {voiceModeEnabled && started && <VoiceQuestionMode
            key={voiceRevision}
            binding={binding.current}
            active={questionMode === "voice" && !sessionExpired}
            configured={voiceConfigured}
            mockEnabled={showSamples}
            startBlocked={previewSessions && (starting || deleting)}
            closeScope={previewSessions ? pendingVoiceClose : undefined}
            stopRef={voiceStop}
            startRef={voiceStart}
            onPhaseChange={setVoicePhase}
            onLinesChange={lines => receiveVoiceLines(lines, voiceTranscript)}
            onSessionExpired={expireVoiceSession}
          />}
          {showSamples && <details className="sample-controls"><summary>예시 상태 확인</summary><p>실제 서비스 연결 전, 오류와 만료 상황을 확인하는 개발용 메뉴예요.</p><label><input type="checkbox" checked={failNextAnswer} disabled={loading || sessionExpired} onChange={(event) => setFailNextAnswer(event.target.checked)} /> 다음 질문에서 답변 오류 보기</label><button className="outline-button" disabled={sessionExpired} onClick={expireSession}>세션 만료 보기</button></details>}
        </section>
        <p className="chat-footer">역사 자료를 바탕으로 재구성한 AI예요. 실제 세종대왕이 남긴 말과는 다를 수 있어요.</p>
      </div>
    </section>
    {archiveDrawer}
    {resetOpen && <Overlay titleId="reset-title" className="reset-modal" onClose={() => setResetOpen(false)}><h2 id="reset-title">지금 대화를 보관하고<br />새 대화를 시작할까요?</h2><p>지금 대화는 이전 대화에 보관돼요.<br />진행 중인 답변은 멈춰요.</p>{archiveError && <p role="alert">{archiveError}</p>}<div className="modal-actions"><button className="outline-button" onClick={() => setResetOpen(false)}>계속 대화하기</button><button className="primary-button" onClick={reset}>새로 시작하기</button></div></Overlay>}
    {homeConfirm && <Overlay titleId="home-confirm-title" className="reset-modal" onClose={() => setHomeConfirm(false)}><h2 id="home-confirm-title">첫 화면으로 돌아갈까요?</h2><p>현재 대화는 이전 대화에 보관돼요.</p>{archiveError && <p role="alert">{archiveError}</p>}<div className="modal-actions"><button className="outline-button" onClick={() => setHomeConfirm(false)}>계속 대화하기</button><button className="primary-button" onClick={() => void returnHome()}>보관하고 돌아가기</button></div></Overlay>}
    {previewUpdateDialog}
    {sessionExpired && !previewUpdateMessage && <Overlay titleId="expired-title" className="reset-modal session-expired-modal" onClose={() => {}} dismissible={false}><Icon name="clock" /><h2 id="expired-title">대화 시간이 만료되었어요</h2><p>새 대화를 시작하면<br />세종대왕과 다시 이야기할 수 있어요.</p>{archiveError && <p role="alert">{archiveError}</p>}<div className="modal-actions single-action"><button className="primary-button" onClick={reset}>새 대화 시작하기</button></div></Overlay>}
  </main>;
}

// #149: shown next to the conversation title only while the student and Sejong take turns.
const VOICE_TURN: Partial<Record<VoicePhase, string>> = {
  listening: "말씀해 주세요", thinking: "답변 준비 중", speaking: "세종대왕이 답하고 있어요",
};

const VOICE_PENDING_LABEL: Partial<Record<VoicePhase, string>> = {
  requestingMic: "마이크 확인 중…", connecting: "연결 중…", ending: "종료 중…",
};

// 지연 측정은 팀 테스트 경로와 #149 별도 시험 경로에서만 보인다.
const VOICE_TIMING_BASE_PATHS = ["/sejong-review", "/voice-ui"];

type VoiceIconName = "start" | "connecting" | "listening" | "thinking" | "speaking" | "end";

function VoiceIcon({ name }: { name: VoiceIconName }) {
  return <svg className={`voice-icon voice-icon-${name}`} viewBox="0 0 24 24" aria-hidden="true"><use href={appPath(`/images/voice-ui/voice-controls.svg#${name}`)} /></svg>;
}

function VoiceQuestionMode({ active, binding, configured, mockEnabled = false, startBlocked, closeScope, stopRef, startRef, onPhaseChange, onLinesChange, onSessionExpired }: {
  binding?: SessionBinding | null; active: boolean; configured: boolean; mockEnabled?: boolean;
  startBlocked: boolean; closeScope?: VoiceCloseScope;
  stopRef: { current: (() => Promise<void>) | null }; startRef: { current: (() => void) | null };
  onPhaseChange: (phase: VoicePhase) => void; onLinesChange: (lines: VoiceLine[]) => void; onSessionExpired: () => void;
}) {
  const { state, start, stop } = useSpeechEngineVoice(binding, undefined, closeScope);
  const [mockPhase, setMockPhase] = useState<VoicePhase>("idle");
  const [mockLines, setMockLines] = useState<VoiceLine[]>([]);
  const [delayStop, setDelayStop] = useState(false);
  const [mockQuestion, setMockQuestion] = useState("한글은 왜 만드셨나요?");
  const mockStopPromise = useRef<Promise<void> | null>(null);
  const mockTimers = useRef<number[]>([]);
  const phase = mockEnabled ? mockPhase : state.phase;
  const lines = mockEnabled ? mockLines : state.lines;
  const effectiveConfigured = mockEnabled || configured;
  const error = !mockEnabled && state.error ? VOICE_ERROR_MESSAGES[state.error] : null;
  const canStart = canStartVoice(phase);

  function clearMockTimers() {
    for (const timer of mockTimers.current) window.clearTimeout(timer);
    mockTimers.current = [];
  }

  useEffect(() => clearMockTimers, []);

  async function mockStop() {
    clearMockTimers();
    if (mockStopPromise.current) return mockStopPromise.current;
    if (mockPhase === "idle" || mockPhase === "ended") return;
    setMockPhase("ending");
    const closing = (delayStop ? new Promise<void>((resolve) => setTimeout(resolve, 5000)) : Promise.resolve()).then(() => {
      mockStopPromise.current = null;
      setMockPhase("ended");
    });
    mockStopPromise.current = closing;
    return closing;
  }

  function mockStart() {
    if (!canStartVoice(mockPhase)) return;
    clearMockTimers();
    setMockPhase("requestingMic");
    const connectTimer = window.setTimeout(() => {
      setMockPhase("connecting");
      const listenTimer = window.setTimeout(() => {
        setMockPhase("listening");
      }, 800);
      mockTimers.current.push(listenTimer);
    }, 800);
    mockTimers.current.push(connectTimer);
  }

  function sendMockVoiceEvent() {
    if (mockPhase !== "listening") return;
    const text = mockQuestion.trim() || "한글은 왜 만드셨나요?";
    setMockLines((prev) => [...prev, { role: "user", text }]);
    setMockPhase("thinking");
    const speakTimer = window.setTimeout(() => {
      setMockPhase("speaking");
      setMockLines((prev) => [...prev, { role: "agent", text: "백성이 쉽게 글을 익혀 자기 뜻을 펼 수 있도록 만들었단다." }]);
      const listenTimer = window.setTimeout(() => {
        setMockPhase("listening");
      }, 1200);
      mockTimers.current.push(listenTimer);
    }, 1200);
    mockTimers.current.push(speakTimer);
  }

  const activeStop = mockEnabled ? mockStop : stop;
  const activeStart = mockEnabled ? mockStart : start;
  useEffect(() => {
    stopRef.current = activeStop;
    // The single voice button calls this; the hook's own guard still prevents a second connection.
    const startNow = () => { if (effectiveConfigured && canStart && !startBlocked) void activeStart(); };
    startRef.current = startNow;
    return () => {
      if (stopRef.current === activeStop) stopRef.current = null;
      if (startRef.current === startNow) startRef.current = null;
    };
  });
  useEffect(() => { onPhaseChange(phase); }, [onPhaseChange, phase]);
  useEffect(() => () => onPhaseChange("idle"), [onPhaseChange]);
  useEffect(() => { onLinesChange(lines); }, [lines, onLinesChange]);
  useEffect(() => { if (active && !mockEnabled && state.error === "sessionExpired") onSessionExpired(); }, [active, mockEnabled, onSessionExpired, state.error]);
  useEffect(() => { if (!active && !["idle", "ended", "ending"].includes(phase)) void activeStop(); }, [active, phase]);
  const showTiming = VOICE_TIMING_BASE_PATHS.includes(process.env.NEXT_PUBLIC_SEJONG_BASE_PATH ?? "") && !mockEnabled;
  // Start/stop and the turn status live in the question row and the conversation title (#149).
  return <section className="poc-control-card voice-mode-panel" aria-label="음성 대화 안내" hidden={!active || (!error && !mockEnabled && !showTiming)}>
    {error && <div className="answer-bubble error-bubble" role="alert"><strong>{error.title}</strong><p>{error.message}</p><p>음성 대화 시작을 눌러 다시 시도할 수 있어요.</p></div>}
    {showTiming && <VoiceTimingPanel room={state.conversationId} turn={state.measuredTurn} binding={binding} />}
    {mockEnabled && <div className="poc-actions" style={{ marginTop: error ? "12px" : 0, flexWrap: "wrap", alignItems: "center", gap: "8px" }}><input type="text" aria-label="모의 음성 질문 내용" value={mockQuestion} onChange={(event) => setMockQuestion(event.target.value)} disabled={mockPhase !== "listening"} style={{ padding: "6px 10px", borderRadius: "8px", border: "1px solid #cbd5e1", fontSize: "14px" }} /><button type="button" className="outline-button" disabled={mockPhase !== "listening"} onClick={sendMockVoiceEvent}>음성 이벤트 보내기</button><label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "13px" }}><input type="checkbox" checked={delayStop} onChange={(event) => setDelayStop(event.target.checked)} /> 종료 5초 지연</label></div>}
  </section>;
}

function Scene({ intro = false }: { intro?: boolean }) {
  return <div className={`scene ${intro ? "intro-scene" : "chat-scene"}`}><Image src={appPath(`/images/scene-${intro ? "intro" : "chat"}.png`)} alt="궁궐 앞에서 책을 들고 반갑게 인사하는 세종대왕" fill sizes={intro ? "(max-width: 760px) 100vw, 47vw" : "(max-width: 760px) 100vw, 28vw"} preload /><span className="scene-badge">AI로 재구성한 세종대왕</span></div>;
}

function ChatIcon() { return <Image className="chat-icon" src={appPath("/images/icon-chat.png")} alt="" width={36} height={36} />; }
function Avatar({ student = false }: { student?: boolean }) { return <Image className="avatar" src={appPath(`/images/avatar-${student ? "student" : "sejong"}.png`)} alt="" width={48} height={48} />; }

// Native dialog supplies focus trapping, Escape dismissal, and modal semantics.
function Overlay({ children, titleId, className, onClose, dismissible = true }: { children: ReactNode; titleId: string; className: string; onClose: () => void; dismissible?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    element?.showModal();
    document.body.style.overflow = "hidden";
    return () => { element?.close(); document.body.style.overflow = overflow; previous?.focus(); };
  }, []);
  return <dialog ref={dialog} className={className} aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); if (dismissible) onClose(); }} onClick={(event) => { if (!dismissible || event.target !== event.currentTarget) return; const bounds = event.currentTarget.getBoundingClientRect(); if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose(); }}>{children}</dialog>;
}

function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, ReactNode> = {
    arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    mic: <><rect x="9" y="2" width="6" height="13" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8" /></>,
    send: <path d="m21 3-7 18-4-7-7-4 18-7ZM10 14 21 3" />,
    speaker: <><path d="M11 4 5 9H2v6h3l6 5V4Zm4 4a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14" /></>,
    document: <><path d="M14 2H5v20h14V7l-5-5Zm0 0v5h5M8 12h8m-8 4h8" /></>,
    chevron: <path d="m6 9 6 6 6-6" />,
    info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6m0-10v1" /></>,
  };
  return <svg className="line-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}
