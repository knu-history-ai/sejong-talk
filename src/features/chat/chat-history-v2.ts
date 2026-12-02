import { appStorageKey } from "../../lib/app-scope";
import { browserUuid } from "../../lib/browser-uuid";
import {
  belongsToCurrentEpoch, CHAT_CLEAR_EVENT_KEY, CHAT_HISTORY_KEY, CHAT_ITEM_PREFIX,
  clearAllSavedChats, isValidSavedChat, MAX_SAVED_CHATS, type SavedChat,
} from "./chat-history";

const DATABASE = appStorageKey("sejong-chat-archive-v2");
const CHATS = "chats";
const META = "meta";
const ARCHIVE = "archive";

export type ArchiveSnapshot = {
  chats: SavedChat[];
  generation: string;
  skipped: number;
  legacyCleanupPending?: boolean;
};
type ArchiveMeta = { generation: string; migrationSkipped: number };
type ArchiveOperation = { kind: "read" } | { kind: "save"; chat: SavedChat; generation: string } | { kind: "clear" };
type ArchiveRecord = { chat: SavedChat; content: string };

function newestFirst(a: SavedChat, b: SavedChat): number {
  return Date.parse(b.savedAt) - Date.parse(a.savedAt);
}

function readLegacyArchive(storage: Storage): { chats: SavedChat[]; skipped: number } {
  const candidates: SavedChat[] = [];
  let skipped = 0;

  const add = (value: unknown) => {
    if (isValidSavedChat(value)) candidates.push(value);
    else skipped += 1;
  };
  const parse = (raw: string): unknown => {
    try { return JSON.parse(raw); }
    catch { return undefined; }
  };
  const aggregate = storage.getItem(CHAT_HISTORY_KEY);
  if (aggregate !== null) {
    const parsed = parse(aggregate);
    if (Array.isArray(parsed)) {
      // Match the legacy reader's precedence on equal timestamps.
      for (let i = parsed.length - 1; i >= 0; i--) add(parsed[i]);
    } else skipped += 1;
  }
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(CHAT_ITEM_PREFIX)) continue;
    const raw = storage.getItem(key);
    if (raw !== null) add(parse(raw));
  }

  const marker = storage.getItem(CHAT_CLEAR_EVENT_KEY);
  const chats = new Map<string, SavedChat>();
  for (const chat of candidates.reverse().sort(newestFirst)) {
    if (belongsToCurrentEpoch(chat, marker) && !chats.has(chat.id)) chats.set(chat.id, chat);
    if (chats.size === MAX_SAVED_CHATS) break;
  }
  return { chats: [...chats.values()], skipped };
}

function chatContent(chat: SavedChat): string {
  const turns = chat.turns.map((turn) => {
    const answer = turn.answer;
    // Merging voice lines assigns a fresh synthetic ID to the same answer each time.
    if (answer?.personaVersion === "voice" && answer.contentVersion === "voice" &&
      typeof answer.answerId === "string" && answer.answerId.startsWith("voice_")) {
      return { ...turn, answer: { ...answer, answerId: undefined } };
    }
    return turn;
  });
  const ordered = new WeakMap<object, object>();
  return JSON.stringify([chat.title, chat.sample, turns], (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    let copy = ordered.get(value);
    if (!copy) {
      copy = Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
      ordered.set(value, copy);
    }
    return copy;
  });
}

function archiveRecord(value: unknown): ArchiveRecord | undefined {
  try {
    if (isValidSavedChat(value)) return { chat: value, content: chatContent(value) };
  } catch { /* Ignore a corrupt structured-cloned row independently. */ }
}

function normalizeChat(chat: SavedChat): SavedChat | undefined {
  if (!Array.isArray(chat?.turns)) return;
  return {
    ...chat,
    turns: chat.turns.map((turn) => turn?.status === "loading" ? { ...turn, status: "cancelled" } : turn),
  };
}

function openArchive(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(DATABASE, 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      request.result.createObjectStore(CHATS, { keyPath: "id" });
      request.result.createObjectStore(META);
    };
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Browser archive is blocked by another connection"));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (blocked) db.close();
      else resolve(db);
    };
  });
}

function transact(db: IDBDatabase, operation: ArchiveOperation): Promise<ArchiveSnapshot> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([META, CHATS], "readwrite");
    const metaStore = transaction.objectStore(META);
    const chatStore = transaction.objectStore(CHATS);
    let snapshot: ArchiveSnapshot;
    let failure: unknown;
    transaction.oncomplete = () => resolve(snapshot);
    transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Browser archive transaction aborted"));
    const abort = (error: unknown) => {
      failure = error;
      transaction.abort();
    };

    if (operation.kind === "clear") {
      try {
        const meta: ArchiveMeta = { generation: browserUuid(), migrationSkipped: 0 };
        chatStore.clear();
        metaStore.put(meta, ARCHIVE);
        snapshot = { chats: [], generation: meta.generation, skipped: 0 };
      } catch (error) { abort(error); }
      return;
    }

    const readMeta = metaStore.get(ARCHIVE);
    const readRows = chatStore.getAll();
    readRows.onsuccess = () => {
      // Queue writes in a request callback while the transaction is still active.
      try {
        let meta = readMeta.result as ArchiveMeta | undefined;
        let rows: unknown[] = readRows.result;
        if (meta === undefined) {
          if (rows.length) throw new Error("Browser archive metadata is missing");
          const legacy = readLegacyArchive(window.localStorage);
          meta = { generation: browserUuid(), migrationSkipped: legacy.skipped };
          rows = legacy.chats;
          for (const chat of legacy.chats) chatStore.put(chat);
          metaStore.put(meta, ARCHIVE);
        }
        if (!meta || typeof meta.generation !== "string" || !Number.isSafeInteger(meta.migrationSkipped) || meta.migrationSkipped < 0) {
          throw new Error("Browser archive metadata is invalid");
        }

        let skipped = meta.migrationSkipped;
        const chats = new Map<string, ArchiveRecord>();
        for (const row of rows) {
          const record = archiveRecord(row);
          if (record) chats.set(record.chat.id, record);
          else skipped += 1;
        }
        if (operation.kind === "save" && operation.generation === meta.generation) {
          const incoming = archiveRecord(normalizeChat(operation.chat));
          if (!incoming) throw new Error("Cannot save an invalid browser archive chat");
          if (incoming.chat.turns.length) {
            const { chat, content } = incoming;
            if (chats.get(chat.id)?.content !== content) {
              chats.set(chat.id, incoming);
              chatStore.put(chat);
            }
          }
        }
        // IndexedDB and the migration snapshot can enumerate rows in different orders.
        const sorted = [...chats.values()].map(({ chat }) => chat)
          .sort((a, b) => newestFirst(a, b) || a.id.localeCompare(b.id));
        // Reads and stale saves should never mutate an initialized archive.
        if (operation.kind === "save" && operation.generation === meta.generation) {
          for (const chat of sorted.slice(MAX_SAVED_CHATS)) chatStore.delete(chat.id);
        }
        snapshot = { chats: sorted.slice(0, MAX_SAVED_CHATS), generation: meta.generation, skipped };
      } catch (error) { abort(error); }
    };
  });
}

async function runArchive(operation: ArchiveOperation): Promise<ArchiveSnapshot> {
  const db = await openArchive();
  try { return await transact(db, operation); }
  finally { db.close(); }
}

export function readArchive(): Promise<ArchiveSnapshot> {
  return runArchive({ kind: "read" });
}

export function saveArchive(chat: SavedChat, generation: string): Promise<ArchiveSnapshot> {
  return runArchive({ kind: "save", chat, generation });
}

export async function clearArchive(): Promise<ArchiveSnapshot> {
  const snapshot = await runArchive({ kind: "clear" });
  // Clear retained rollback data only after the IndexedDB clear commits.
  try { clearAllSavedChats(window.localStorage, snapshot.generation); }
  catch { return { ...snapshot, legacyCleanupPending: true }; }
  return snapshot;
}
