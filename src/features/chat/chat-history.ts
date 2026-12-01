import type { Answer, ApiError } from "@/contracts";
import type { VoiceLine } from "@/features/realtime-voice/voice-state";

export type ConversationStatus = "loading" | "failed" | "answered" | "cancelled";
export type Conversation = { question: string; answer: Answer | null; error?: ApiError; status: ConversationStatus; fixed?: boolean; order?: number };
export type OrderedVoiceLine = VoiceLine & { order: number };
export interface SavedChat {
  id: string;
  title: string;
  savedAt: string;
  sample: boolean;
  turns: Conversation[];
}
export const CHAT_HISTORY_KEY = "sejong-chat-history-v1";
export const CHAT_CLEAR_EVENT_KEY = "sejong-chat-clear";
export const MAX_SAVED_CHATS = 30;
type StorageLike = Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>;

export function mergeConversationTurns(history: Conversation[], voiceLines: OrderedVoiceLine[]): Conversation[] {
  const voiceTurns: Conversation[] = [];
  let pendingQuestion: OrderedVoiceLine | null = null;
  for (const line of voiceLines) {
    if (line.role === "user") {
      if (pendingQuestion) voiceTurns.push({ question: pendingQuestion.text, order: pendingQuestion.order, status: "cancelled", answer: null });
      pendingQuestion = line;
    } else if (pendingQuestion) {
      voiceTurns.push({ question: pendingQuestion.text, order: pendingQuestion.order, status: "answered", answer: {
        answerId: `voice_${crypto.randomUUID()}`, kind: "conversation", text: line.text, factIds: [], sources: [], personaVersion: "voice", contentVersion: "voice",
      } });
      pendingQuestion = null;
    }
  }
  if (pendingQuestion) voiceTurns.push({ question: pendingQuestion.text, order: pendingQuestion.order, status: "cancelled", answer: null });
  return [...history, ...voiceTurns].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

export function clearSavedChats(storage: Pick<Storage, "removeItem">): void {
  storage.removeItem(CHAT_HISTORY_KEY);
}

export function readSavedChats(storage: StorageLike): SavedChat[] {
  const raw = storage.getItem(CHAT_HISTORY_KEY);
  if (raw === null) return [];
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data) || !data.every((chat) => chat && typeof chat.id === "string" &&
    typeof chat.title === "string" && typeof chat.savedAt === "string" && Number.isFinite(Date.parse(chat.savedAt)) &&
    typeof chat.sample === "boolean" && Array.isArray(chat.turns) && chat.turns.every((turn: Conversation) =>
      turn && typeof turn.question === "string" && ["failed", "answered", "cancelled"].includes(turn.status) &&
      (turn.answer === null || (typeof turn.answer?.text === "string" && Array.isArray(turn.answer.sources) && turn.answer.sources.every((source) =>
        source && typeof source.id === "string" && typeof source.title === "string" && typeof source.institution === "string" && typeof source.url === "string")))))) {
    throw new Error("Invalid saved chats");
  }
  return data.slice(0, MAX_SAVED_CHATS);
}

export function saveChat(storage: StorageLike, chat: SavedChat, options?: { expectedClearToken?: string | null }): SavedChat[] {
  const hasClearGuard = options !== undefined && "expectedClearToken" in options;
  if (hasClearGuard && storage.getItem(CHAT_CLEAR_EVENT_KEY) !== options.expectedClearToken) return [];
  const previous = readSavedChats(storage);
  if (!chat.turns.length) return previous;
  const next = [{ ...chat, turns: chat.turns.map((turn) => ({ ...turn, status: turn.status === "loading" ? "cancelled" as const : turn.status })) },
    ...previous.filter((item) => item.id !== chat.id)].slice(0, MAX_SAVED_CHATS);
  storage.setItem(CHAT_HISTORY_KEY, JSON.stringify(next));
  // Fallback for browsers without Web Locks: if a clear slipped in, drop only this chat, never other tabs' newer records.
  if (hasClearGuard && storage.getItem(CHAT_CLEAR_EVENT_KEY) !== options.expectedClearToken) {
    const rest = readSavedChats(storage).filter((item) => item.id !== chat.id);
    if (rest.length) storage.setItem(CHAT_HISTORY_KEY, JSON.stringify(rest));
    else storage.removeItem?.(CHAT_HISTORY_KEY);
    return rest;
  }
  return next;
}

export const CHAT_LOCK_NAME = "sejong-chat-history-lock";
type LockManagerLike = { request<T>(name: string, callback: () => Promise<T>): Promise<T> };

/** Serializes archive writes and delete-all across tabs. Without Web Locks the task runs synchronously. */
export function runExclusive<T>(task: () => T,
  locks: LockManagerLike | undefined = typeof navigator !== "undefined" ? (navigator.locks as unknown as LockManagerLike | undefined) : undefined): T | Promise<T> {
  if (!locks) return task();
  return locks.request(CHAT_LOCK_NAME, async () => task());
}
