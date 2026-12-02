import { appStorageKey } from "../../lib/app-scope";
import { browserUuid } from "../../lib/browser-uuid";
import {
  belongsToCurrentEpoch, CHAT_CLEAR_EVENT_KEY, CHAT_HISTORY_KEY, CHAT_ITEM_PREFIX,
  clearAllSavedChats, isValidSavedChat, MAX_SAVED_CHATS, type SavedChat,
} from "./chat-history";

const DATABASE = appStorageKey("sejong-chat-archive-v2");
// Older clients clear the store unconditionally and cannot honor the recorded delete boundary.
const DATABASE_VERSION = 4;
const CHATS = "chats";
const META = "meta";
const ARCHIVE = "archive";
const CLEAR_CUTOFF = "clear-cutoff";
const ARCHIVE_ORDER = "operation-order";
const START_POSITIONS = "accepted-start-positions";
const MAX_START_POSITIONS = 32;
let orderDatabase: Promise<IDBDatabase> | undefined;

export type ArchiveSnapshot = {
  chats: SavedChat[];
  generation: string;
  revision: number;
  skipped: number;
  pendingDeletions: ArchiveDeletion[];
  clearedThrough?: number;
  clearedSessionId?: string;
  clearedSessionStart?: number;
  instanceId?: string;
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
export type ArchivePosition = { readonly instanceId: string; readonly order: number };
type StartPosition = { sessionId: string; position: ArchivePosition; archiveGeneration?: string; confirmed?: boolean };
type ArchiveReservation = Omit<StartPosition, "sessionId">;
type ArchiveWrite =
  | { kind: "save"; chat: ArchivedChat; generation: string; start?: ArchivePosition }
  | { kind: "begin-deletion"; expectedGeneration: string; target: ArchiveDeletion["target"]; id?: string; confirmation?: ArchivePosition; targetStart?: ArchivePosition }
  | { kind: "compat-clear" };
type ArchivedChat = SavedChat & { archiveStart?: ArchivePosition; previousSessionId?: string };
type ArchiveRecord = { chat: ArchivedChat; content: string };
type ClearCutoff = { generation: string; position: ArchivePosition; targetSessionId?: string; targetStart?: ArchivePosition };
type FinalizeStart = { previousSessionId?: string };
type ArchiveResult = ArchiveSnapshot & { deletion: ArchiveDeletion | null };
type ArchiveTransactionResult = { snapshot: ArchiveSnapshot; deletion: ArchiveDeletion | null };
type RequestHandler = <T>(request: IDBRequest<T>, handle: (value: T) => void) => void;

export class LegacyArchiveMarkerUnverifiedError extends Error {}

function isNewerThanClear(start: ArchivePosition | undefined, cutoff: ArchivePosition | undefined): boolean {
  return !!start && !!cutoff && start.instanceId === cutoff.instanceId &&
    Number.isSafeInteger(start.order) && start.order > cutoff.order;
}

export function archiveAccepts(
  snapshot: Pick<ArchiveSnapshot, "generation" | "clearedThrough" | "instanceId">,
  generation: string,
  start?: ArchivePosition,
): boolean {
  if (start && (start.instanceId !== snapshot.instanceId || !Number.isSafeInteger(start.order))) return false;
  if (start && snapshot.clearedThrough !== undefined) {
    return start.order > snapshot.clearedThrough;
  }
  return snapshot.generation === generation;
}

type ArchiveBoundary = Pick<ArchiveSnapshot, "instanceId" | "clearedThrough" | "clearedSessionId" | "clearedSessionStart">;

/** A later session may keep new turns even if it replaced the target more than once. */
export function successorCutoff(snapshot: ArchiveBoundary, start?: ArchivePosition, previousSessionId?: string): number | undefined {
  if (!start || start.instanceId !== snapshot.instanceId || !snapshot.clearedSessionId ||
      snapshot.clearedThrough === undefined || start.order > snapshot.clearedThrough) return;
  if (snapshot.clearedSessionStart !== undefined ? start.order > snapshot.clearedSessionStart
      : previousSessionId === snapshot.clearedSessionId) return snapshot.clearedThrough;
}

export function turnSurvives(observedOrder: number | undefined, cutoff: number): boolean {
  // A turn observes the current counter without incrementing it. Equality includes the delete click.
  return observedOrder !== undefined && Number.isSafeInteger(observedOrder) && observedOrder >= cutoff;
}

function retainSuccessorTurns(chat: ArchivedChat, boundary: ArchiveBoundary): ArchivedChat | undefined {
  const cutoff = successorCutoff(boundary, chat.archiveStart, chat.previousSessionId);
  if (cutoff === undefined) return;
  const turns = chat.turns.filter(turn => turnSurvives(turn.observedArchiveOrder, cutoff));
  if (turns.length === 0) return;
  if (turns.length === chat.turns.length) return chat;
  return { ...chat, title: turns[0].question.slice(0, 40), turns };
}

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

function normalizeChat(chat: ArchivedChat): ArchivedChat | undefined {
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

function openOrderDatabase(): Promise<IDBDatabase> {
  orderDatabase ??= openArchive().then(db => {
    const forget = () => {
      db.close();
      orderDatabase = undefined;
    };
    db.onversionchange = forget;
    db.onclose = forget;
    return db;
  }, error => {
    orderDatabase = undefined;
    throw error;
  });
  return orderDatabase;
}

/** Observe the order at delivery, independently of when the transcript is archived. */
export async function observeArchiveOrder(): Promise<ArchivePosition | undefined> {
  const db = await openOrderDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(META);
    const request = transaction.objectStore(META).get(ARCHIVE_ORDER);
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? new Error("Could not read browser archive order"));
  });
}

/** Reserve an operation before opening the potentially delayed records transaction. */
export async function reserveArchiveOrder(database?: IDBDatabase, sessionId?: string): Promise<ArchivePosition> {
  const reservation = await updateArchiveOrder(database, sessionId, "reserve");
  if (!reservation) throw new Error("Could not reserve browser archive operation");
  return reservation.position;
}

async function updateArchiveOrder(
  database: IDBDatabase | undefined,
  sessionId: string | undefined,
  mode: "reserve" | "existing" | FinalizeStart,
): Promise<ArchiveReservation | null> {
  const db = database ?? await openOrderDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(META, "readwrite");
    const counters = transaction.objectStore(META);
    const starts = sessionId ? counters.get(START_POSITIONS) : null;
    const finalize = typeof mode === "object" ? mode : undefined;
    const cutoff = finalize ? counters.get(CLEAR_CUTOFF) : null;
    const archiveMeta = counters.get(ARCHIVE);
    const request = counters.get(ARCHIVE_ORDER);
    let next: ArchiveReservation | null = null;
    request.onsuccess = () => {
      const previous = request.result as ArchivePosition | undefined;
      if (previous && (typeof previous.instanceId !== "string" || !Number.isSafeInteger(previous.order) ||
          previous.order < 0 || previous.order >= Number.MAX_SAFE_INTEGER)) {
        transaction.abort();
        return;
      }
      const positions = Array.isArray(starts?.result) ? starts.result as StartPosition[] : [];
      const existing = positions.find(entry => entry?.sessionId === sessionId && previous &&
        entry.position?.instanceId === previous.instanceId && Number.isSafeInteger(entry.position.order) &&
        entry.position.order <= previous.order);
      const generation = readMeta(archiveMeta.result)?.generation;
      if (finalize) {
        if (!existing?.archiveGeneration || !generation) return;
        const boundary = matchingClearCutoff(cutoff?.result, generation, previous?.instanceId);
        const accepted = archiveAccepts({
          generation, instanceId: previous?.instanceId, clearedThrough: boundary?.position.order,
        }, existing.archiveGeneration, existing.position);
        const replacement = boundary && sessionId !== boundary.targetSessionId && successorCutoff(
          cutoffSnapshot(boundary), existing.position, finalize.previousSessionId,
        ) !== undefined;
        if (!accepted && !replacement) return;
        if (existing.confirmed && accepted) {
          next = existing;
          return;
        }
        // A browser clear can reserve an order before writing its cutoff. Confirm
        // the new session's order after commitment so that delayed clear leaves it intact.
      } else if (existing || mode === "existing") {
        next = existing ?? null;
        return;
      }
      const position = { instanceId: previous?.instanceId ?? browserUuid(), order: (previous?.order ?? 0) + 1 };
      next = { position, archiveGeneration: generation, ...(finalize ? { confirmed: true } : {}) };
      counters.put(position, ARCHIVE_ORDER);
      if (sessionId) {
        // A retry of a confirmed server session must keep its position across a reload and any later clear.
        counters.put([
          ...positions.filter(entry => entry?.sessionId !== sessionId).slice(1 - MAX_START_POSITIONS),
          { sessionId, ...next },
        ], START_POSITIONS);
      }
    };
    transaction.oncomplete = () => resolve(next);
    transaction.onabort = () => reject(transaction.error ?? new Error("Could not reserve browser archive operation"));
  });
}

async function runArchive<T>(
  run: (stores: { metaStore: IDBObjectStore; chatStore: IDBObjectStore }, read: RequestHandler, done: (result: T) => void) => void,
  database?: IDBDatabase,
): Promise<T> {
  const db = database ?? await openArchive();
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
  } finally { if (!database) db.close(); }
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

function cutoffSnapshot(cutoff?: ClearCutoff): ArchiveBoundary {
  if (!cutoff) return {};
  return {
    instanceId: cutoff.position.instanceId, clearedThrough: cutoff.position.order,
    clearedSessionId: cutoff.targetSessionId, clearedSessionStart: cutoff.targetStart?.order,
  };
}

function snapshot(meta: ArchiveMeta, chats: SavedChat[], skipped = meta.migrationSkipped, cutoff?: ClearCutoff, instanceId?: string): ArchiveSnapshot {
  return {
    chats, generation: meta.generation, revision: meta.revision, skipped, pendingDeletions: meta.pendingDeletions,
    ...cutoffSnapshot(cutoff),
    ...(instanceId ? { instanceId } : {}),
  };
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

function matchingClearCutoff(value: unknown, generation?: string, instanceId?: string): ClearCutoff | undefined {
  const boundary = value as ClearCutoff | undefined;
  return boundary && boundary.generation === generation && boundary.position?.instanceId === instanceId &&
    Number.isSafeInteger(boundary.position?.order) ? boundary : undefined;
}

function archiveSnapshot(operation?: ArchiveWrite, database?: IDBDatabase): Promise<ArchiveTransactionResult> {
  return runArchive(({ metaStore, chatStore }, read, done) => {
    const metaRequest = metaStore.get(ARCHIVE);
    const orderRequest = metaStore.get(ARCHIVE_ORDER);
    const cutoffRequest = metaStore.get(CLEAR_CUTOFF);
    read(chatStore.getAll(), (storedRows: unknown[]) => {
      let meta = readMeta(metaRequest.result);
      const instanceId = (orderRequest.result as ArchivePosition | undefined)?.instanceId;
      const currentCutoff = matchingClearCutoff(cutoffRequest.result, meta?.generation, instanceId);
      const cutoff = currentCutoff?.position;
      const intent = operation?.kind === "begin-deletion" ? operation : undefined;
      const existingDeletion = intent?.id === undefined
        ? undefined : meta?.pendingDeletions.find((pending) => pending.id === intent.id);
      const matches = intent && meta && intent.expectedGeneration === meta.generation &&
        (!intent.confirmation || intent.confirmation.instanceId === instanceId);
      if (operation?.kind === "compat-clear" || (matches && !existingDeletion)) {
        const cleared = beginDeletion(meta, intent?.target ?? null, intent?.id ?? browserUuid());
        const confirmation = intent?.confirmation;
        const keepCutoff = isNewerThanClear(cutoff, confirmation);
        const through = keepCutoff ? cutoff : confirmation;
        const newCutoff: ClearCutoff | undefined = through && {
          generation: cleared.meta.generation,
          position: through,
          targetSessionId: keepCutoff ? currentCutoff?.targetSessionId : intent?.target?.sessionId,
          targetStart: keepCutoff ? currentCutoff?.targetStart :
            intent?.targetStart?.instanceId === through.instanceId ? intent.targetStart : undefined,
        };
        const retained: ArchivedChat[] = [];
        for (const row of storedRows) {
          const chat = archiveRecord(row)?.chat;
          if (!chat || !newCutoff) continue;
          if (isNewerThanClear(chat.archiveStart, through)) {
            retained.push(chat);
            continue;
          }
          const surviving = retainSuccessorTurns(chat, cutoffSnapshot(newCutoff));
          if (surviving) {
            if (surviving !== chat) chatStore.put(surviving);
            retained.push(surviving);
          }
        }
        retained.sort((a, b) => newestFirst(a, b) || a.id.localeCompare(b.id));
        if (retained.length) {
          const kept = new Set<IDBValidKey>(retained.map(({ id }) => id));
          read(chatStore.getAllKeys(), keys => {
            for (const key of keys) if (!kept.has(key)) chatStore.delete(key);
          });
        } else chatStore.clear();
        if (newCutoff) metaStore.put(newCutoff, CLEAR_CUTOFF);
        else metaStore.delete(CLEAR_CUTOFF);
        metaStore.put(cleared.meta, ARCHIVE);
        done({ snapshot: snapshot(cleared.meta, retained, 0, newCutoff, instanceId), deletion: cleared.deletion });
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
      let writable: ArchivedChat | undefined;
      if (operation?.kind === "save") {
        const boundary = { generation: meta.generation, instanceId, ...cutoffSnapshot(currentCutoff) };
        const chat = { ...operation.chat, archiveStart: operation.start };
        writable = archiveAccepts(boundary, operation.generation, operation.start) ? chat : retainSuccessorTurns(chat, boundary);
      }
      let update: SavedChat | undefined;
      let hadPrevious = false;
      if (writable) {
        const incoming = archiveRecord(normalizeChat(writable));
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
      const evicted = writable ? sorted.slice(MAX_SAVED_CHATS).filter((chat) => chat !== update || hadPrevious) : [];
      const put = update && retained.includes(update);
      if (put) chatStore.put(update);
      for (const chat of evicted) chatStore.delete(chat.id);
      if (put || evicted.length) meta.revision += 1;
      if (initialize || put || evicted.length) metaStore.put(meta, ARCHIVE);
      done({ snapshot: snapshot(meta, retained, skipped, currentCutoff, instanceId), deletion: existingDeletion ?? null });
    });
  }, database);
}

/** Check storage before changing a server session and reuse the checked connection for confirmation. */
export async function prepareArchiveForStart() {
  const database = await openArchive();
  const read = async () => (await archiveSnapshot(undefined, database)).snapshot;
  try {
    await reserveArchiveOrder(database);
    await read();
    return {
      read,
      reserve: (sessionId?: string) => updateArchiveOrder(database, sessionId, "reserve"),
      existing: (sessionId: string) => updateArchiveOrder(database, sessionId, "existing"),
      finalize: (sessionId: string, previousSessionId?: string) =>
        updateArchiveOrder(database, sessionId, { previousSessionId }),
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

export async function readArchive(): Promise<ArchiveSnapshot> {
  await openOrderDatabase();
  return (await archiveSnapshot()).snapshot;
}

export async function saveArchive(chat: ArchivedChat, generation: string, start?: ArchivePosition): Promise<ArchiveSnapshot> {
  return (await archiveSnapshot({ kind: "save", chat, generation, start })).snapshot;
}

export async function beginArchiveDeletion(expectedGeneration: string, target: ArchiveDeletion["target"], id?: string, confirmation?: ArchivePosition, targetStart?: ArchivePosition): Promise<ArchiveResult> {
  const result = await archiveSnapshot({ kind: "begin-deletion", expectedGeneration, target: target && { ...target }, id, confirmation, targetStart });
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
