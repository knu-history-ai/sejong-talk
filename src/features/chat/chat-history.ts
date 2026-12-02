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
const VERSIONED_CLEAR_PREFIX = "v2:";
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

function itemKey(id: string, clearToken: string | null): string {
  // A new epoch uses different keys so a stale write or cleanup cannot overwrite the same chat ID.
  const epoch = clearToken?.startsWith(VERSIONED_CLEAR_PREFIX) ? `${encodeURIComponent(clearToken)}/` : "";
  return `${CHAT_ITEM_PREFIX}${epoch}${id}`;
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
 * When storage is full the first write can fail; removing the records frees space for a retry.
 * After the marker lands, keep any saves already made under it. Returns the exact stored marker.
 */
export function clearAllSavedChats(storage: StorageLike & Pick<Storage, "removeItem">, clearId: string): string {
  const clearToken = `${VERSIONED_CLEAR_PREFIX}${clearId}`;
  try {
    storage.setItem(CHAT_CLEAR_EVENT_KEY, clearToken);
  } catch {
    clearSavedChats(storage);
    storage.setItem(CHAT_CLEAR_EVENT_KEY, clearToken);
  }
  for (const key of [...listItemKeys(storage), CHAT_HISTORY_KEY]) {
    const raw = storage.getItem(key);
    if (raw === null) continue;
    if (key !== CHAT_HISTORY_KEY && hasClearToken(raw, clearToken)) continue;
    if (storage.getItem(CHAT_CLEAR_EVENT_KEY) !== clearToken) break;
    storage.removeItem(key);
  }
  return clearToken;
}

function hasClearToken(raw: string, clearToken: string): boolean {
  try { return JSON.parse(raw)?.clearToken === clearToken; }
  catch { return false; } // Delete-all also removes malformed saved records.
}

function belongsToCurrentEpoch(chat: SavedChat, currentMarker: string | null): boolean {
  // Old clear markers and old saves carry no shared generation information. Preserve untagged
  // records in that format. Only a versioned delete can definitively invalidate untagged writes.
  if (!("clearToken" in chat)) return !currentMarker?.startsWith(VERSIONED_CLEAR_PREFIX);
  return chat.clearToken === currentMarker;
}

export function readSavedChats(storage: StorageLike): SavedChat[] {
  const records: SavedChat[] = [];
  const byId = new Map<string, { chat: SavedChat; order: number }>();
  const legacyRaw = storage.getItem(CHAT_HISTORY_KEY);
  if (legacyRaw !== null) {
    const data: unknown = JSON.parse(legacyRaw);
    if (!Array.isArray(data) || !data.every(isValidSavedChat)) throw new Error("Invalid saved chats");
    for (let i = data.length - 1; i >= 0; i--) records.push(data[i]);
  }
  for (const key of listItemKeys(storage)) {
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidSavedChat(parsed)) throw new Error("Invalid saved chats");
    records.push(parsed);
  }
  // Check the marker after collecting records so a clear during the scan also invalidates them.
  const currentMarker = storage.getItem(CHAT_CLEAR_EVENT_KEY);
  for (const [order, chat] of records.entries()) {
    if (belongsToCurrentEpoch(chat, currentMarker)) byId.set(chat.id, { chat, order });
  }
  return [...byId.values()]
    .sort((a, b) => Date.parse(b.chat.savedAt) - Date.parse(a.chat.savedAt) || b.order - a.order)
    .map((entry) => entry.chat)
    .slice(0, MAX_SAVED_CHATS);
}

export function saveChat(storage: StorageLike, chat: SavedChat, options?: { expectedClearToken?: string | null }): SavedChat[] {
  const clearToken = storage.getItem(CHAT_CLEAR_EVENT_KEY);
  if (options && "expectedClearToken" in options && clearToken !== options.expectedClearToken) return readSavedChats(storage);
  const previous = readSavedChats(storage);
  if (!chat.turns.length) return previous;
  const normalized: SavedChat = {
    ...chat,
    // Tag the item with the epoch it was written in so readers can ignore it after a delete-all.
    clearToken,
    turns: chat.turns.map((turn) => ({ ...turn, status: turn.status === "loading" ? "cancelled" as const : turn.status })),
  };
  const key = itemKey(normalized.id, clearToken);
  storage.setItem(key, JSON.stringify(normalized));
  // If another tab cleared history before or during setItem, remove only this stale item without touching newer chats.
  if (storage.getItem(CHAT_CLEAR_EVENT_KEY) !== clearToken) {
    storage.removeItem?.(key);
    return readSavedChats(storage);
  }
  const all = [normalized, ...previous.filter((item) => item.id !== normalized.id)]
    .sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt));
  for (const evicted of all.slice(MAX_SAVED_CHATS)) storage.removeItem?.(itemKey(evicted.id, clearToken));
  return all.slice(0, MAX_SAVED_CHATS);
}
