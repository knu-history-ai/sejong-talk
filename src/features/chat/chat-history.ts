import { appStorageKey } from "../../lib/app-scope";
import { browserUuid } from "../../lib/browser-uuid";
import type { Answer, ApiError } from "@/contracts";
import type { VoiceLine } from "@/features/realtime-voice/voice-state";

export type ConversationStatus = "loading" | "failed" | "answered" | "cancelled";
export type Conversation = { question: string; answer: Answer | null; error?: ApiError; status: ConversationStatus; fixed?: boolean; turnId?: string; requestId?: string; order?: number; observedArchiveOrder?: number };
export type OrderedVoiceLine = VoiceLine & { order: number; turnId?: string };

export function getHistoryAnswer(item: Conversation): string {
  if (item.status === "answered") return item.answer?.text ?? "";
  if (item.status === "failed") {
    const message = item.error?.message;
    return typeof message === "string" ? message : "지금은 답변을 가져오지 못했어요.";
  }
  if (item.status === "loading") return "이 질문의 답변은 아직 보관되지 않았어요.";
  return "답변 준비를 멈췄어요.";
}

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
type StoredChat = { chat: SavedChat; item?: { key: string; raw: string } };

export function mergeConversationTurns(history: Conversation[], voiceLines: OrderedVoiceLine[]): Conversation[] {
  const voiceTurns: Conversation[] = [];
  let pending: Conversation | undefined;
  for (const line of voiceLines) {
    if (line.role === "user") {
      if (pending) voiceTurns.push({ ...pending, status: "cancelled" });
      pending = {
        question: line.text, order: line.order, turnId: line.turnId,
        status: line.turnId ? "loading" : "cancelled", answer: null,
      };
    } else if (pending) {
      voiceTurns.push({ ...pending, status: "answered", answer: {
        answerId: `voice_${pending.turnId ?? browserUuid()}`, kind: "conversation", text: line.text,
        factIds: [], sources: [], personaVersion: "voice", contentVersion: "voice",
      } });
      pending = undefined;
    }
  }
  if (pending) voiceTurns.push(pending);
  return [...history, ...voiceTurns].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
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

export function isValidSavedChat(chat: unknown): chat is SavedChat {
  if (!chat || typeof chat !== "object") return false;
  const candidate = chat as SavedChat;
  return typeof candidate.id === "string" && typeof candidate.title === "string" &&
    typeof candidate.savedAt === "string" && Number.isFinite(Date.parse(candidate.savedAt)) &&
    typeof candidate.sample === "boolean" && Array.isArray(candidate.turns) &&
    candidate.turns.every((turn: Conversation) =>
      turn && typeof turn.question === "string" && (["failed", "answered", "cancelled"].includes(turn.status) ||
        (turn.status === "loading" && typeof turn.turnId === "string")) &&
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

export function belongsToCurrentEpoch(chat: SavedChat, currentMarker: string | null): boolean {
  // Old clear markers and old saves carry no shared generation information. Preserve untagged
  // records in that format. Only a versioned delete can definitively invalidate untagged writes.
  if (!("clearToken" in chat)) return !currentMarker?.startsWith(VERSIONED_CLEAR_PREFIX);
  return chat.clearToken === currentMarker;
}

function readChatRecords(storage: StorageLike, writtenKey?: string): StoredChat[] {
  const records: StoredChat[] = [];
  const legacyRaw = storage.getItem(CHAT_HISTORY_KEY);
  if (legacyRaw !== null) {
    const data: unknown = JSON.parse(legacyRaw);
    if (!Array.isArray(data) || !data.every(isValidSavedChat)) throw new Error("Invalid saved chats");
    for (let i = data.length - 1; i >= 0; i--) records.push({ chat: data[i] });
  }
  const itemKeys = listItemKeys(storage);
  // Include the just-written item even when keys cannot be enumerated.
  if (writtenKey !== undefined && !itemKeys.includes(writtenKey)) itemKeys.push(writtenKey);
  for (const key of itemKeys) {
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidSavedChat(parsed)) throw new Error("Invalid saved chats");
    records.push({ chat: parsed, item: { key, raw } });
  }
  // Check the marker after collecting records so a clear during the scan also invalidates them.
  const currentMarker = storage.getItem(CHAT_CLEAR_EVENT_KEY);
  return records.filter(({ chat }) => belongsToCurrentEpoch(chat, currentMarker));
}

function retainNewest(records: StoredChat[]): Map<string, StoredChat> {
  const newestFirst = [...records].reverse()
    .sort((a, b) => Date.parse(b.chat.savedAt) - Date.parse(a.chat.savedAt));
  const retained = new Map<string, StoredChat>();
  for (const record of newestFirst) {
    if (retained.has(record.chat.id)) continue;
    retained.set(record.chat.id, record);
    if (retained.size === MAX_SAVED_CHATS) break;
  }
  return retained;
}

export function readSavedChats(storage: StorageLike): SavedChat[] {
  return [...retainNewest(readChatRecords(storage)).values()].map(({ chat }) => chat);
}

export function saveChat(storage: StorageLike, chat: SavedChat, options?: { expectedClearToken?: string | null }): SavedChat[] {
  const clearToken = storage.getItem(CHAT_CLEAR_EVENT_KEY);
  if (options && "expectedClearToken" in options && clearToken !== options.expectedClearToken) return readSavedChats(storage);
  // Validate stored data before writing.
  const previous = readChatRecords(storage);
  if (!chat.turns.length) return [...retainNewest(previous).values()].map(({ chat }) => chat);
  const normalized: SavedChat = {
    ...chat,
    // Tag the item with the epoch it was written in so readers can ignore it after a delete-all.
    clearToken,
    turns: chat.turns.map((turn) => ({ ...turn, status: turn.status === "loading" ? "cancelled" as const : turn.status })),
  };
  // An eviction can only remove the revision it saw, even if another tab has since saved the same chat.
  const key = `${CHAT_ITEM_PREFIX}revision/${browserUuid()}`;
  const raw = JSON.stringify(normalized);
  storage.setItem(key, raw);
  // If another tab cleared history before or during setItem, remove only this stale item without touching newer chats.
  if (storage.getItem(CHAT_CLEAR_EVENT_KEY) !== clearToken) {
    if (storage.getItem(key) === raw) storage.removeItem?.(key);
    return readSavedChats(storage);
  }
  // Rescan after the write so retention includes saves that landed during this operation.
  const records = readChatRecords(storage, key);
  const retained = retainNewest(records);
  for (const record of records) {
    const { item } = record;
    // Legacy array entries share one key, so only individually stored items can be removed here.
    if (!item || retained.get(record.chat.id) === record) continue;
    if (storage.getItem(item.key) !== item.raw) continue;
    if (storage.getItem(CHAT_CLEAR_EVENT_KEY) !== clearToken) return readSavedChats(storage);
    storage.removeItem?.(item.key);
  }
  return [...retained.values()].map(({ chat }) => chat);
}
