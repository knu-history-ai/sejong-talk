import { appStorageKey } from "../../lib/app-scope";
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
  /** Clear-marker value when this chat was written. A different current marker means it was deleted. */
  clearToken?: string | null;
}
export const CHAT_HISTORY_KEY = appStorageKey("sejong-chat-history-v1");
export const CHAT_ITEM_PREFIX = appStorageKey("sejong-chat-item-");
export const CHAT_CLEAR_EVENT_KEY = appStorageKey("sejong-chat-clear");
export const MAX_SAVED_CHATS = 30;
type StorageLike = Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem" | "key" | "length">>;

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

function itemKey(id: string): string {
  return `${CHAT_ITEM_PREFIX}${id}`;
}

function listItemKeys(storage: Partial<Pick<Storage, "length" | "key">>): string[] {
  if (typeof storage.length !== "number" || typeof storage.key !== "function") return [];
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(CHAT_ITEM_PREFIX)) keys.push(key);
  }
  return keys;
}

function isValidSavedChat(chat: unknown): chat is SavedChat {
  if (!chat || typeof chat !== "object") return false;
  const candidate = chat as SavedChat;
  return typeof candidate.id === "string" && typeof candidate.title === "string" &&
    typeof candidate.savedAt === "string" && Number.isFinite(Date.parse(candidate.savedAt)) &&
    typeof candidate.sample === "boolean" && Array.isArray(candidate.turns) &&
    candidate.turns.every((turn: Conversation) =>
      turn && typeof turn.question === "string" && ["failed", "answered", "cancelled"].includes(turn.status) &&
      (turn.answer === null || (typeof turn.answer?.text === "string" && Array.isArray(turn.answer.sources) &&
        turn.answer.sources.every((source) =>
          source && typeof source.id === "string" && typeof source.title === "string" &&
          typeof source.institution === "string" && typeof source.url === "string"))));
}

export function clearSavedChats(storage: Pick<Storage, "removeItem"> & Partial<Pick<Storage, "length" | "key">>): void {
  for (const key of listItemKeys(storage)) storage.removeItem(key);
  storage.removeItem(CHAT_HISTORY_KEY);
}

/**
 * Delete-all. The clear marker is what stops other tabs' in-flight saves, so it must really be written.
 * When storage is full the first write can fail; removing the records frees space for a retry, and a final
 * sweep drops anything that slipped in before the marker landed. Throws if the marker still cannot be written.
 */
export function clearAllSavedChats(storage: Pick<Storage, "setItem" | "removeItem"> & Partial<Pick<Storage, "length" | "key">>, clearToken: string): void {
  let markerWritten = false;
  try { storage.setItem(CHAT_CLEAR_EVENT_KEY, clearToken); markerWritten = true; } catch { /* Retried after freeing space. */ }
  clearSavedChats(storage);
  if (!markerWritten) storage.setItem(CHAT_CLEAR_EVENT_KEY, clearToken);
  clearSavedChats(storage);
}

// A chat written by a tab whose clear marker is no longer current belongs to a conversation that was deleted.
function belongsToCurrentEpoch(chat: SavedChat, currentMarker: string | null): boolean {
  if (currentMarker === null) return !("clearToken" in chat) || chat.clearToken === null;
  return chat.clearToken === currentMarker;
}

export function readSavedChats(storage: StorageLike): SavedChat[] {
  const currentMarker = storage.getItem(CHAT_CLEAR_EVENT_KEY);
  const byId = new Map<string, { chat: SavedChat; order: number }>();
  let order = 0;
  const legacyRaw = storage.getItem(CHAT_HISTORY_KEY);
  if (legacyRaw !== null) {
    const data: unknown = JSON.parse(legacyRaw);
    if (!Array.isArray(data) || !data.every(isValidSavedChat)) throw new Error("Invalid saved chats");
    for (let i = data.length - 1; i >= 0; i--) byId.set(data[i].id, { chat: data[i], order: order++ });
  }
  for (const key of listItemKeys(storage)) {
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidSavedChat(parsed)) throw new Error("Invalid saved chats");
    byId.set(parsed.id, { chat: parsed, order: order++ });
  }
  return [...byId.values()]
    .filter((entry) => belongsToCurrentEpoch(entry.chat, currentMarker))
    .sort((a, b) => Date.parse(b.chat.savedAt) - Date.parse(a.chat.savedAt) || b.order - a.order)
    .map((entry) => entry.chat)
    .slice(0, MAX_SAVED_CHATS);
}

export function saveChat(storage: StorageLike, chat: SavedChat, options?: { expectedClearToken?: string | null }): SavedChat[] {
  const hasClearGuard = options !== undefined && "expectedClearToken" in options;
  if (hasClearGuard && storage.getItem(CHAT_CLEAR_EVENT_KEY) !== options.expectedClearToken) return readSavedChats(storage);
  const previous = readSavedChats(storage);
  if (!chat.turns.length) return previous;
  const normalized: SavedChat = {
    ...chat,
    // Tag the item with the epoch it was written in so readers can ignore it after a delete-all.
    ...(hasClearGuard ? { clearToken: options.expectedClearToken ?? null } : {}),
    turns: chat.turns.map((turn) => ({ ...turn, status: turn.status === "loading" ? "cancelled" as const : turn.status })),
  };
  const key = itemKey(normalized.id);
  storage.setItem(key, JSON.stringify(normalized));
  // If another tab cleared history before or during setItem, remove only this stale item without touching newer chats.
  if (hasClearGuard && storage.getItem(CHAT_CLEAR_EVENT_KEY) !== options.expectedClearToken) {
    storage.removeItem?.(key);
    return readSavedChats(storage);
  }
  const all = [normalized, ...previous.filter((item) => item.id !== normalized.id)]
    .sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt));
  for (const evicted of all.slice(MAX_SAVED_CHATS)) storage.removeItem?.(itemKey(evicted.id));
  return all.slice(0, MAX_SAVED_CHATS);
}
