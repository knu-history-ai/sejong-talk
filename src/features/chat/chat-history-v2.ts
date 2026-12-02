import { appStorageKey } from "../../lib/app-scope";
import { browserUuid } from "../../lib/browser-uuid";
import {
  belongsToCurrentEpoch, CHAT_CLEAR_EVENT_KEY, CHAT_HISTORY_KEY, CHAT_ITEM_PREFIX,
  clearAllSavedChats, isValidSavedChat, MAX_SAVED_CHATS, type SavedChat,
} from "./chat-history";

const DATABASE = appStorageKey("sejong-chat-archive-v2");
// Version 1 would overwrite both the deletion journal and the record generation on retry.
const DATABASE_VERSION = 2;
const CHATS = "chats";
const META = "meta";
const ARCHIVE = "archive";

export type ArchiveSnapshot = {
  chats: SavedChat[];
  generation: string;
  revision: number;
  skipped: number;
  pendingDeletions: ArchiveDeletion[];
  legacyCleanupPending?: boolean;
};
export type ArchiveDeletion = {
  id: string;
  target: { sessionId: string; generation: string } | null;
  serverPending: boolean;
  legacyPending: boolean;
  generation: string;
};
type ArchiveMeta = Pick<ArchiveSnapshot, "generation" | "revision" | "pendingDeletions"> & {
  migrationSkipped: number;
  legacyMarker?: string | null;
};
type ArchiveWrite =
  | { kind: "save"; chat: SavedChat; generation: string }
  | { kind: "begin-deletion"; expectedGeneration: string; target: ArchiveDeletion["target"]; id?: string }
  | { kind: "compat-clear" };
type ArchiveRecord = { chat: SavedChat; content: string };
type ArchiveResult = ArchiveSnapshot & { deletion: ArchiveDeletion | null };
type ArchiveTransactionResult = { snapshot: ArchiveSnapshot; deletion: ArchiveDeletion | null };
type RequestHandler = <T>(request: IDBRequest<T>, handle: (value: T) => void) => void;

export class LegacyArchiveMarkerUnverifiedError extends Error {}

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
    const request = window.indexedDB.open(DATABASE, DATABASE_VERSION);
    let blocked = false;
    request.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion === 0) {
        request.result.createObjectStore(CHATS, { keyPath: "id" });
        request.result.createObjectStore(META);
      }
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

async function runArchive<T>(
  run: (stores: { metaStore: IDBObjectStore; chatStore: IDBObjectStore }, read: RequestHandler, done: (result: T) => void) => void,
): Promise<T> {
  const db = await openArchive();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction([META, CHATS], "readwrite");
      const metaStore = transaction.objectStore(META);
      const chatStore = transaction.objectStore(CHATS);
      let result: T;
      let failure: unknown;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Browser archive transaction aborted"));
      const abort = (error: unknown) => {
        failure = error;
        transaction.abort();
      };
      const read: RequestHandler = (request, handle) => {
        request.onsuccess = () => {
          // Schedule dependent work while the transaction is active.
          try { handle(request.result); }
          catch (error) { abort(error); }
        };
      };
      try { run({ metaStore, chatStore }, read, (value) => { result = value; }); }
      catch (error) { abort(error); }
    });
  } finally { db.close(); }
}

function readMeta(value: unknown): ArchiveMeta | undefined {
  if (value === undefined) return;
  const raw = value as Partial<ArchiveMeta> | null;
  const revision = raw?.revision ?? 0;
  const pendingDeletions = raw?.pendingDeletions ?? [];
  if (typeof raw?.generation !== "string" || typeof raw.migrationSkipped !== "number" ||
    !Number.isSafeInteger(raw.migrationSkipped) || raw.migrationSkipped < 0 ||
    !Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(pendingDeletions)) {
    throw new Error("Browser archive metadata is invalid");
  }
  return { generation: raw.generation, migrationSkipped: raw.migrationSkipped, revision, pendingDeletions, legacyMarker: raw.legacyMarker };
}

function snapshot(meta: ArchiveMeta, chats: SavedChat[], skipped = meta.migrationSkipped): ArchiveSnapshot {
  return { chats, generation: meta.generation, revision: meta.revision, skipped, pendingDeletions: meta.pendingDeletions };
}

function beginDeletion(meta: ArchiveMeta | undefined, target: ArchiveDeletion["target"], id: string) {
  const generation = browserUuid();
  const deletion: ArchiveDeletion = { id, target, generation, serverPending: target !== null, legacyPending: true };
  let legacyMarker: string | null | undefined;
  try { legacyMarker = window.localStorage.getItem(CHAT_CLEAR_EVENT_KEY); }
  catch { /* An unavailable rollback mirror must not block the IndexedDB deletion. */ }
  // The newest clear takes over mirror cleanup. Older server targets still need their own receipts.
  const superseded = (meta?.pendingDeletions ?? [])
    .filter(({ serverPending }) => serverPending)
    .map((pending) => ({ ...pending, legacyPending: false }));
  return {
    meta: { generation, migrationSkipped: 0, revision: (meta?.revision ?? 0) + 1, legacyMarker, pendingDeletions: [...superseded, deletion] },
    deletion,
  };
}

function archiveSnapshot(operation?: ArchiveWrite): Promise<ArchiveTransactionResult> {
  return runArchive(({ metaStore, chatStore }, read, done) => {
    const metaRequest = metaStore.get(ARCHIVE);
    read(chatStore.getAll(), (storedRows: unknown[]) => {
      let meta = readMeta(metaRequest.result);
      const intent = operation?.kind === "begin-deletion" ? operation : undefined;
      const existingDeletion = intent?.id === undefined
        ? undefined : meta?.pendingDeletions.find((pending) => pending.id === intent.id);
      const matches = intent && meta && intent.expectedGeneration === meta.generation;
      if (operation?.kind === "compat-clear" || (matches && !existingDeletion)) {
        const cleared = beginDeletion(meta, intent?.target ?? null, intent?.id ?? browserUuid());
        chatStore.clear();
        metaStore.put(cleared.meta, ARCHIVE);
        done({ snapshot: snapshot(cleared.meta, []), deletion: cleared.deletion });
        return;
      }

      let rows = storedRows;
      const initialize = meta === undefined;
      if (!meta) {
        if (rows.length) throw new Error("Browser archive metadata is missing");
        const legacy = readLegacyArchive(window.localStorage);
        meta = { generation: browserUuid(), migrationSkipped: legacy.skipped, revision: 0, pendingDeletions: [] };
        rows = legacy.chats;
        for (const chat of legacy.chats) chatStore.put(chat);
      }

      let skipped = meta.migrationSkipped;
      const chats = new Map<string, ArchiveRecord>();
      for (const row of rows) {
        const record = archiveRecord(row);
        if (record) chats.set(record.chat.id, record);
        else skipped += 1;
      }
      const canSave = operation?.kind === "save" && operation.generation === meta.generation;
      let update: SavedChat | undefined;
      let hadPrevious = false;
      if (canSave) {
        const incoming = archiveRecord(normalizeChat(operation.chat));
        if (!incoming) throw new Error("Cannot save an invalid browser archive chat");
        const previous = chats.get(incoming.chat.id);
        if (incoming.chat.turns.length && previous?.content !== incoming.content) {
          update = incoming.chat;
          hadPrevious = previous !== undefined;
          chats.set(update.id, incoming);
        }
      }
      const sorted = [...chats.values()].map(({ chat }) => chat)
        .sort((a, b) => newestFirst(a, b) || a.id.localeCompare(b.id));
      const retained = sorted.slice(0, MAX_SAVED_CHATS);
      const evicted = canSave ? sorted.slice(MAX_SAVED_CHATS).filter((chat) => chat !== update || hadPrevious) : [];
      const put = update && retained.includes(update);
      if (put) chatStore.put(update);
      for (const chat of evicted) chatStore.delete(chat.id);
      if (put || evicted.length) meta.revision += 1;
      if (initialize || put || evicted.length) metaStore.put(meta, ARCHIVE);
      done({ snapshot: snapshot(meta, retained, skipped), deletion: existingDeletion ?? null });
    });
  });
}

export async function readArchive(): Promise<ArchiveSnapshot> {
  return (await archiveSnapshot()).snapshot;
}

export async function saveArchive(chat: SavedChat, generation: string): Promise<ArchiveSnapshot> {
  return (await archiveSnapshot({ kind: "save", chat, generation })).snapshot;
}

export async function beginArchiveDeletion(expectedGeneration: string, target: ArchiveDeletion["target"], id?: string): Promise<ArchiveResult> {
  const result = await archiveSnapshot({ kind: "begin-deletion", expectedGeneration, target: target && { ...target }, id });
  return { ...result.snapshot, deletion: result.deletion };
}

function finishArchiveDeletion(id: string, obligation: "serverPending" | "legacyPending"): Promise<void> {
  return runArchive(({ metaStore }, read, done) => {
    read(metaStore.get(ARCHIVE), (raw) => {
      const meta = readMeta(raw);
      const receipt = meta?.pendingDeletions.find((pending) => pending.id === id);
      if (meta && receipt?.[obligation]) {
        if (obligation === "legacyPending") {
          if (receipt.generation !== meta.generation) { done(undefined); return; }
          // Serialize the mirror update with newer clears. A failed mirror write leaves the receipt pending.
          const storage = window.localStorage;
          const marker = storage.getItem(CHAT_CLEAR_EVENT_KEY);
          const ownMarker = `v2:${receipt.generation}`;
          if (meta.legacyMarker === undefined && marker !== ownMarker) {
            throw new LegacyArchiveMarkerUnverifiedError("Cannot verify the rollback mirror generation");
          }
          if (marker === ownMarker || marker === meta.legacyMarker) {
            clearAllSavedChats(storage, receipt.generation);
          }
          // A different marker represents another clear in a legacy build. Keep its new archives.
          delete meta.legacyMarker;
        }
        meta.pendingDeletions = meta.pendingDeletions.map((pending) =>
          pending.id === id ? { ...pending, [obligation]: false } : pending)
          .filter((pending) => pending.serverPending || pending.legacyPending);
        meta.revision += 1;
        metaStore.put(meta, ARCHIVE);
      }
      done(undefined);
    });
  });
}

export function finishArchiveServerDeletion(id: string): Promise<void> {
  return finishArchiveDeletion(id, "serverPending");
}

export function finishArchiveLegacyDeletion(id: string): Promise<void> {
  return finishArchiveDeletion(id, "legacyPending");
}

/** @deprecated Compatibility wrapper for callers predating the deletion journal. */
export async function clearArchive(): Promise<ArchiveSnapshot> {
  const { deletion, snapshot: result } = await archiveSnapshot({ kind: "compat-clear" });
  if (!deletion) return result;
  try { await finishArchiveLegacyDeletion(deletion.id); }
  catch { return { ...result, legacyCleanupPending: true }; }
  return readArchive();
}
