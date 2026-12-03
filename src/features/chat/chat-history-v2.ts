import { appStorageKey } from "../../lib/app-scope";
import { browserUuid } from "../../lib/browser-uuid";
import {
  belongsToCurrentEpoch, CHAT_CLEAR_EVENT_KEY, CHAT_HISTORY_KEY, CHAT_ITEM_PREFIX,
  clearAllSavedChats, isValidSavedChat, MAX_SAVED_CHATS, type SavedChat,
} from "./chat-history";

const DATABASE = appStorageKey("sejong-chat-archive-v2");
// Fence clients that replace a whole shared transcript on each save.
const DATABASE_VERSION = 5;
const CHATS = "chats";
const META = "meta";
const ARCHIVE = "archive";
const CLEAR_CUTOFF = "clear-cutoff";
const ARCHIVE_ORDER = "operation-order";
const DELETE_RESERVATIONS = "delete-reservations";
const START_POSITIONS = "accepted-start-positions";
const MAX_START_POSITIONS = 32;
let orderDatabase: Promise<IDBDatabase> | undefined;
let readyOrderDatabase: IDBDatabase | undefined;
const archiveObservation = Symbol("archive observation");
let lastArchiveObservation = 0;

export type ArchiveSnapshot = {
  [archiveObservation]: number;
  chats: SavedChat[];
  generation: string;
  revision: number;
  skipped: number;
  pendingDeletions: ArchiveDeletion[];
  completedDeletionId?: string;
  readOnlyWithoutInstance?: boolean;
  clearedThrough?: number;
  previousGeneration?: string;
  survivingStarts?: SurvivorStart[];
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
export type ArchiveDeletionState = Pick<ArchiveSnapshot,
  typeof archiveObservation | "instanceId" | "generation" | "revision" | "pendingDeletions" | "completedDeletionId" |
  "clearedThrough" | "previousGeneration" | "clearedSessionId" | "clearedSessionStart" | "survivingStarts">;

/** Compare when IndexedDB supplied the data, even if a completion callback arrives late. */
export function archiveObservationPredates(candidate: ArchiveDeletionState, current: ArchiveDeletionState): boolean {
  return candidate[archiveObservation] < current[archiveObservation];
}
type ArchiveMeta = Pick<ArchiveSnapshot, "generation" | "revision" | "pendingDeletions"> & {
  migrationSkipped: number;
  legacyMarker?: string | null;
};
// Each confirmed linear succession has an independent identity. Storage order is not server order.
type ServerLineage = { readonly root: string; readonly rank: number };
export type ArchivePosition = { readonly instanceId: string; readonly order: number; readonly sessionId?: string; readonly deletionId?: string; readonly lineage?: ServerLineage };
type SurvivorStart = { sessionId: string; order: number; generation: string };
type StartPosition = {
  sessionId: string; position: ArchivePosition; archiveGeneration?: string; confirmed?: boolean;
  previousSessionId?: string; publishedGeneration?: string; successorId?: string;
};
type ArchiveReservation = Omit<StartPosition, "sessionId">;
type ArchiveWrite =
  | { kind: "save"; chat: ArchivedChat; generation: string; start?: ArchivePosition }
  | { kind: "begin-deletion"; expectedGeneration: string; target: ArchiveDeletion["target"]; id?: string; confirmation?: ArchivePosition; targetStart?: ArchivePosition }
  | { kind: "compat-clear" };
type ArchivedChat = SavedChat & { archiveStart?: ArchivePosition; previousSessionId?: string };
type ArchiveRecord = { chat: ArchivedChat; content: string };
type DeleteIntent = {
  id: string; expectedGeneration: string; target: ArchiveDeletion["target"]; targetStart?: ArchivePosition;
};
export type DeleteReservation = DeleteIntent & { position: ArchivePosition };
type ClearCutoff = { generation: string; previousGeneration?: string; completedReservation?: DeleteReservation; survivingStarts?: SurvivorStart[]; position: ArchivePosition; targetSessionId?: string; targetStart?: ArchivePosition };
type FinalizeStart = { previousSessionId?: string };
type ArchiveResult = ArchiveSnapshot & { deletion: ArchiveDeletion | null };
type ArchiveTransactionResult = { snapshot: ArchiveSnapshot; deletion: ArchiveDeletion | null };
type RequestHandler = <T>(request: IDBRequest<T>, handle: (value: T) => void) => void;

export class LegacyArchiveMarkerUnverifiedError extends Error {}
class UninitializedArchiveError extends Error {}

function isNewerThanClear(start: ArchivePosition | undefined, cutoff: ArchivePosition | undefined): boolean {
  return !!start && !!cutoff && start.instanceId === cutoff.instanceId &&
    Number.isSafeInteger(start.order) && start.order > cutoff.order;
}

type ArchiveBoundary = Pick<ArchiveSnapshot, "instanceId" | "clearedThrough" | "clearedSessionId" | "clearedSessionStart" | "previousGeneration">;

export function archiveAccepts(
  snapshot: ArchiveBoundary & Pick<ArchiveSnapshot, "generation">,
  generation: string,
  start?: ArchivePosition,
): boolean {
  if (start && (start.instanceId !== snapshot.instanceId || !Number.isSafeInteger(start.order))) return false;
  if (start && snapshot.clearedThrough !== undefined) {
    if (start.sessionId && start.sessionId === snapshot.clearedSessionId) return false;
    return start.order > snapshot.clearedThrough &&
      (generation === snapshot.generation || generation === snapshot.previousGeneration);
  }
  return snapshot.generation === generation;
}

/** A confirmed predecessor relationship can run opposite to local reservation order. */
export function successorCutoff(
  snapshot: ArchiveBoundary & { generation?: string }, start?: ArchivePosition, previousSessionId?: string,
  sessionId = start?.sessionId, archiveGeneration?: string,
): number | undefined {
  if (archiveGeneration !== undefined && archiveGeneration !== snapshot.generation &&
      archiveGeneration !== snapshot.previousGeneration) return;
  if (!start || start.instanceId !== snapshot.instanceId || !Number.isSafeInteger(start.order) ||
      !snapshot.clearedSessionId || sessionId === snapshot.clearedSessionId ||
      snapshot.clearedThrough === undefined || start.order > snapshot.clearedThrough) return;
  if (previousSessionId === snapshot.clearedSessionId ||
      (snapshot.clearedSessionStart !== undefined && start.order > snapshot.clearedSessionStart)) return snapshot.clearedThrough;
}

/** Resolve a published transcript against one committed snapshot, even when its tab missed a generation. */
export function archiveSessionBoundary(
  snapshot: ArchiveBoundary & Pick<ArchiveSnapshot, "generation" | "survivingStarts">, generation: string,
  start: ArchivePosition, sessionId: string, previousSessionId?: string,
): { kind: "active" } | { kind: "trim"; through: number } | { kind: "expired" } {
  if (!sessionId || start.instanceId !== snapshot.instanceId || !Number.isSafeInteger(start.order) ||
      (start.sessionId && start.sessionId !== sessionId) || sessionId === snapshot.clearedSessionId) return { kind: "expired" };
  const through = snapshot.clearedThrough;
  if (through !== undefined && start.sessionId && snapshot.survivingStarts) {
    const survivor = snapshot.survivingStarts.some(entry => entry.sessionId === sessionId && entry.order === start.order &&
      (entry.generation === generation || snapshot.generation === generation));
    if (!survivor && !(generation === snapshot.generation && start.order > through)) return { kind: "expired" };
    return start.order > through ? { kind: "active" } : { kind: "trim", through };
  }
  if (archiveAccepts(snapshot, generation, start)) return { kind: "active" };
  const cutoff = successorCutoff(snapshot, start, previousSessionId, sessionId, generation);
  return cutoff === undefined ? { kind: "expired" } : { kind: "trim", through: cutoff };
}

function laterInLineage(start: ArchivePosition, boundary: ClearCutoff): boolean {
  const target = boundary.targetStart;
  if (!target?.lineage || !start.lineage || !boundary.targetSessionId ||
      target.sessionId !== boundary.targetSessionId || target.instanceId !== start.instanceId) return false;
  return start.lineage.root === target.lineage.root && start.lineage.rank > target.lineage.rank;
}

/** Only server-confirmed links establish descent. Retired parents may witness a link but cannot be advanced themselves. */
function descendsFrom(parent: string | undefined, boundary: ClearCutoff, positions: StartPosition[]): boolean {
  const seen = new Set<string>();
  while (parent && !seen.has(parent)) {
    if (parent === boundary.targetSessionId) return true;
    seen.add(parent);
    const receipt = positions.find(entry => entry.confirmed && entry.sessionId === parent &&
      entry.position.sessionId === parent && entry.position.instanceId === boundary.position.instanceId);
    if (receipt && laterInLineage(receipt.position, boundary)) return true;
    parent = receipt?.previousSessionId;
  }
  return false;
}

function advanceSurvivors(positions: StartPosition[], next: ClearCutoff, prior?: ClearCutoff): StartPosition[] {
  const survivors: SurvivorStart[] = [];
  next.survivingStarts = survivors;
  return positions.map(entry => {
    const start = entry.position;
    if (!entry.confirmed || !entry.archiveGeneration || entry.archiveGeneration !== next.previousGeneration ||
        start.sessionId !== entry.sessionId || start.instanceId !== next.position.instanceId ||
        !Number.isSafeInteger(start.order) || entry.sessionId === next.targetSessionId) return entry;
    if (!isNewerThanClear(start, next.position) && !laterInLineage(start, next) &&
        !descendsFrom(entry.previousSessionId, next, positions)) return entry;
    // An advance is not a publication. Only a server-confirmed start handed to a tab needs an alias.
    const publishedGeneration = entry.publishedGeneration ?? entry.archiveGeneration;
    survivors.push(...(prior?.survivingStarts ?? []).filter(old => old.sessionId === entry.sessionId && old.order !== start.order));
    survivors.push({ sessionId: entry.sessionId, order: start.order, generation: publishedGeneration });
    return { ...entry, archiveGeneration: next.generation, publishedGeneration };
  });
}

export function turnSurvives(observedOrder: number | undefined, cutoff: number): boolean {
  // A turn observes the current counter without incrementing it. Equality includes the delete click.
  return observedOrder !== undefined && Number.isSafeInteger(observedOrder) && observedOrder >= cutoff;
}

function retainedChat(chat: ArchivedChat, cutoff: ClearCutoff): ArchivedChat | undefined {
  const sessionId = chat.archiveStart?.sessionId ?? chat.id;
  if (sessionId === cutoff.targetSessionId || chat.id === cutoff.targetSessionId) return;
  const afterClick = isNewerThanClear(chat.archiveStart, cutoff.position);
  if (chat.archiveStart?.sessionId && cutoff.survivingStarts) {
    const start = chat.archiveStart;
    if (chat.id !== sessionId || start.instanceId !== cutoff.position.instanceId) return;
    // Saved rows outlive the bounded start cache. Their published start and lineage
    // still establish succession. Incoming writes have their owner checked separately.
    if (!afterClick && !laterInLineage(start, cutoff) &&
        !cutoff.survivingStarts.some(entry => entry.sessionId === sessionId && entry.order === start.order)) return;
  } else if (!afterClick && successorCutoff(cutoffSnapshot(cutoff), chat.archiveStart, chat.previousSessionId, sessionId) === undefined) return;
  // Recovery can publish a new start for the same row. Its old turns keep their original receipts.
  const turns = chat.turns.filter(turn => (afterClick && !turn.turnId) ||
    turnSurvives(turn.observedArchiveOrder, cutoff.position.order));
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
    turns: chat.turns.map((turn) => turn?.status === "loading" && !turn.turnId ? { ...turn, status: "cancelled" } : turn),
  };
}

/** Called inside the read/write transaction. A recovered tab can start its local order at one again. */
function mergeArchiveRow(previous: ArchivedChat, incoming: ArchivedChat): ArchivedChat {
  if (!previous.turns.some(turn => turn.turnId) && !incoming.turns.some(turn => turn.turnId)) return incoming;
  const unkeyed = incoming.turns.filter(turn => !turn.turnId);
  const turns = previous.turns.filter(turn => turn.turnId || !unkeyed.length);
  turns.push(...unkeyed);
  const byId = new Map(turns.map((turn, index) => [turn.turnId, index]));
  for (const turn of incoming.turns) {
    if (!turn.turnId) continue;
    const index = byId.get(turn.turnId);
    if (index === undefined) {
      byId.set(turn.turnId, turns.length);
      turns.push(turn);
      continue;
    }
    const saved = turns[index];
    if ((turn.observedArchiveOrder ?? -1) < (saved.observedArchiveOrder ?? -1)) continue;
    if (saved.status === "answered" && turn.status !== "answered") continue;
    if (saved.requestId === turn.requestId && saved.status !== "loading" && turn.status === "loading") continue;
    turns[index] = turn;
  }
  return {
    ...incoming, turns, title: turns[0].question.slice(0, 40),
    archiveStart: isNewerThanClear(previous.archiveStart, incoming.archiveStart) ? previous.archiveStart : incoming.archiveStart,
    savedAt: newestFirst(previous, incoming) < 0 ? previous.savedAt : incoming.savedAt,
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
    readyOrderDatabase = db;
    const forget = () => {
      db.close();
      if (readyOrderDatabase !== db) return;
      readyOrderDatabase = undefined;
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

function readArchiveOrder(db: IDBDatabase, received: boolean): Promise<ArchivePosition | undefined> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(META);
    const store = transaction.objectStore(META);
    const request = store.get(ARCHIVE_ORDER);
    transaction.onabort = () => reject(transaction.error ?? new Error("Could not read browser archive order"));
    if (!received) {
      transaction.oncomplete = () => resolve(request.result);
      return;
    }

    // This transaction only reads. A successful request already saw a committed
    // position, even if the transaction later aborts. Retry a request error once
    // inside the same snapshot so a newer clear cannot advance this answer.
    request.onsuccess = () => resolve(request.result);
    request.onerror = event => {
      event.preventDefault();
      try {
        const retry = store.get(ARCHIVE_ORDER);
        retry.onsuccess = () => resolve(retry.result);
      } catch (error) { reject(error); }
    };
  });
}

export async function observeArchiveOrder(): Promise<ArchivePosition | undefined> {
  return readArchiveOrder(await openOrderDatabase(), false);
}

/** Capture evidence at receipt, before waiting for either a connection or a failed transaction. */
export async function observeReceivedTurnOrder(): Promise<ArchivePosition | undefined> {
  let clearAtDelivery: string | null = null;
  try { clearAtDelivery = window.localStorage.getItem(CHAT_CLEAR_EVENT_KEY); }
  catch { /* The primary observation does not need the rollback mirror. */ }
  if (readyOrderDatabase) {
    try { return await readArchiveOrder(readyOrderDatabase, true); }
    catch { /* No snapshot was obtained. Only a clear witnessed at delivery is safe. */ }
  }
  if (!clearAtDelivery) return;
  const state = await readArchiveDeletionState();
  if (clearAtDelivery === `v2:${state.generation}` && state.instanceId && state.clearedThrough !== undefined) {
    return { instanceId: state.instanceId, order: state.clearedThrough };
  }
}

/** Reserve an operation before opening the potentially delayed records transaction. */
export async function reserveArchiveOrder(database?: IDBDatabase, sessionId?: string): Promise<ArchivePosition> {
  const reservation = await updateArchiveOrder(database, sessionId, "reserve");
  if (!reservation) throw new Error("Could not reserve browser archive operation");
  return reservation.position;
}

function sameTarget(left: DeleteIntent, right: Omit<DeleteIntent, "id">): boolean {
  return left.expectedGeneration === right.expectedGeneration &&
    left.target?.sessionId === right.target?.sessionId && left.target?.generation === right.target?.generation &&
    left.targetStart?.instanceId === right.targetStart?.instanceId && left.targetStart?.order === right.targetStart?.order;
}

/** Pin the confirmed click before the potentially delayed archive open. Reads and failed writes leave it retryable. */
export async function reserveArchiveDeletion(expectedGeneration: string, target: ArchiveDeletion["target"], id: string,
  targetStart?: ArchivePosition): Promise<ArchivePosition | null> {
  const intent = { expectedGeneration, target: target && { ...target }, id, targetStart };
  const database = await openOrderDatabase();
  return runArchive(({ metaStore }, read, done) => {
    const order = metaStore.get(ARCHIVE_ORDER);
    const archive = metaStore.get(ARCHIVE);
    const cutoff = metaStore.get(CLEAR_CUTOFF);
    read(metaStore.get(DELETE_RESERVATIONS), (stored: DeleteReservation[] | undefined) => {
      const counter = order.result as ArchivePosition | undefined;
      const generation = readMeta(archive.result)?.generation;
      const completed = matchingClearCutoff(cutoff.result, generation, counter?.instanceId)?.completedReservation;
      const existing = completed?.id === id ? completed : stored?.find(entry => entry.id === id);
      if (existing) {
        if (!sameTarget(existing, intent)) throw new Error("Deletion reservation does not match its original target");
        done(existing.position);
        return;
      }
      if (!generation || !id || (targetStart && targetStart.instanceId !== counter?.instanceId)) {
        throw new Error("Invalid deletion intent");
      }
      if (expectedGeneration !== generation) {
        done(null);
        return;
      }
      const next = nextArchivePosition(counter);
      const position = { ...next, deletionId: id };
      metaStore.put(next, ARCHIVE_ORDER);
      metaStore.put([...(stored ?? []), { ...intent, position }], DELETE_RESERVATIONS);
      done(position);
    });
  }, database);
}

/** Restore only a still-pending click from this database and generation. Reading it never executes the delete. */
export async function readReservedArchiveDeletion(id: string): Promise<DeleteReservation | null> {
  if (!id) return null;
  const db = await openOrderDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(META, "readonly");
    const store = transaction.objectStore(META);
    const archive = store.get(ARCHIVE);
    const order = store.get(ARCHIVE_ORDER);
    const reservations = store.get(DELETE_RESERVATIONS);
    transaction.oncomplete = () => {
      const pending: DeleteReservation | undefined = Array.isArray(reservations.result)
        ? reservations.result.find(entry => entry?.id === id) : undefined;
      const position = pending?.position;
      const start = pending?.targetStart;
      resolve(pending && position && typeof pending.expectedGeneration === "string" &&
        pending.expectedGeneration === archive.result?.generation && position.deletionId === id &&
        typeof position.instanceId === "string" && position.instanceId === order.result?.instanceId &&
        Number.isSafeInteger(position.order) && position.order > 0 && position.order <= order.result?.order &&
        (!start || (start.instanceId === position.instanceId && Number.isSafeInteger(start.order) && start.order <= position.order)) &&
        (pending.target === null || (typeof pending.target?.sessionId === "string" && typeof pending.target.generation === "string"))
        ? pending : null);
    };
    transaction.onabort = () => reject(transaction.error ?? new Error("Could not read browser deletion reservation"));
  });
}

/** Explicit dialog cancellation. A reload alone neither executes nor removes a reserved click. */
export async function abandonArchiveDeletion(expectedGeneration: string, id: string): Promise<void> {
  const database = await openOrderDatabase();
  return runArchive(({ metaStore }, read, done) => {
    read(metaStore.get(DELETE_RESERVATIONS), (stored: DeleteReservation[] | undefined) => {
      const keep = stored?.filter(entry => entry.id !== id || entry.expectedGeneration !== expectedGeneration);
      if (keep && keep.length !== stored?.length) {
        if (keep.length) metaStore.put(keep, DELETE_RESERVATIONS);
        else metaStore.delete(DELETE_RESERVATIONS);
      }
      done(undefined);
    });
  }, database);
}

function nextArchivePosition(previous?: ArchivePosition): ArchivePosition {
  if (previous && (typeof previous.instanceId !== "string" || !Number.isSafeInteger(previous.order) ||
      previous.order < 0 || previous.order >= Number.MAX_SAFE_INTEGER)) throw new Error("Invalid browser archive order");
  return { instanceId: previous?.instanceId ?? browserUuid(), order: (previous?.order ?? 0) + 1 };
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
        if (boundary && sessionId === boundary.targetSessionId) return;
        // v4 recorded neither the previous generation nor the session ID inside the position.
        // Only finalize follows an authenticated server check, so the direct predecessor suffices here.
        const legacySuccessor = boundary && boundary.previousGeneration === undefined &&
          boundary.survivingStarts === undefined && existing.position.sessionId === undefined &&
          !!boundary.targetSessionId && finalize.previousSessionId === boundary.targetSessionId;
        if (boundary && !legacySuccessor && existing.archiveGeneration !== generation &&
            existing.archiveGeneration !== boundary.previousGeneration) return;
        const state = { generation, instanceId: previous?.instanceId, ...cutoffSnapshot(boundary) };
        const accepted = archiveAccepts(state, existing.archiveGeneration, existing.position);
        if (boundary?.survivingStarts && sessionId && existing.position.sessionId) {
          if (existing.confirmed) {
            const access = archiveSessionBoundary({ ...state, survivingStarts: boundary.survivingStarts },
              existing.archiveGeneration, existing.position, sessionId, existing.previousSessionId);
            if (access.kind === "expired") return;
          } else if (!accepted && !descendsFrom(finalize.previousSessionId, boundary, positions)) return;
        } else if (!accepted && !legacySuccessor && successorCutoff(state, existing.position, finalize.previousSessionId, sessionId) === undefined) return;
        if (existing.confirmed && accepted && (existing.publishedGeneration ?? existing.archiveGeneration) === generation) {
          next = existing;
          return;
        }
        // A browser clear can reserve an order before writing its cutoff. Confirm
        // the new session's order after commitment so that delayed clear leaves it intact.
      } else if (existing || mode === "existing") {
        next = existing ?? null;
        return;
      }
      const position = nextArchivePosition(previous);
      let lineage = existing?.position.lineage;
      if (finalize && sessionId && !existing?.confirmed && !existing?.successorId) {
        const parent = positions.find(entry => entry.sessionId === finalize.previousSessionId &&
          entry.sessionId !== sessionId && entry.position.instanceId === position.instanceId);
        if (parent && (!parent.successorId || parent.successorId === sessionId)) {
          // A server-confirmed edge claims the parent's single continuation in this transaction.
          // An unrelated root or a second branch cannot share its sequence of ranks.
          const origin = parent.position.lineage ?? { root: browserUuid(), rank: 0 };
          parent.position = { ...parent.position, lineage: origin };
          parent.successorId = sessionId;
          lineage = { root: origin.root, rank: origin.rank + 1 };
        }
      }
      const namedPosition = sessionId ? { ...position, sessionId, lineage: lineage ?? { root: browserUuid(), rank: 0 } } : position;
      next = { position: namedPosition, archiveGeneration: generation, ...(existing?.successorId ? { successorId: existing.successorId } : {}),
        ...(finalize ? { confirmed: true, publishedGeneration: generation,
          previousSessionId: existing?.confirmed ? existing.previousSessionId ?? finalize.previousSessionId : finalize.previousSessionId } : {}) };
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
  mode: "readonly" | "readwrite" = "readwrite",
): Promise<T> {
  const db = database ?? await openArchive();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction([META, CHATS], mode);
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
    previousGeneration: cutoff.previousGeneration, clearedSessionId: cutoff.targetSessionId, clearedSessionStart: cutoff.targetStart?.order,
  };
}

function snapshot(meta: ArchiveMeta, chats: SavedChat[], skipped = meta.migrationSkipped, cutoff?: ClearCutoff, instanceId?: string): ArchiveSnapshot {
  return {
    [archiveObservation]: ++lastArchiveObservation,
    chats, generation: meta.generation, revision: meta.revision, skipped, pendingDeletions: meta.pendingDeletions,
    ...cutoffSnapshot(cutoff),
    ...(cutoff?.completedReservation ? { completedDeletionId: cutoff.completedReservation.id } : {}),
    ...(cutoff?.survivingStarts ? { survivingStarts: cutoff.survivingStarts } : {}),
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

function archiveSnapshot(operation?: ArchiveWrite, database?: IDBDatabase,
  mode: "readonly" | "readwrite" = "readwrite"): Promise<ArchiveTransactionResult> {
  return runArchive(({ metaStore, chatStore }, read, done) => {
    const metaRequest = metaStore.get(ARCHIVE);
    const orderRequest = metaStore.get(ARCHIVE_ORDER);
    const cutoffRequest = metaStore.get(CLEAR_CUTOFF);
    const starts = operation?.kind === "begin-deletion" ? metaStore.get(START_POSITIONS) : undefined;
    const reservations = operation?.kind === "begin-deletion" ? metaStore.get(DELETE_RESERVATIONS) : undefined;
    read(chatStore.getAll(), (storedRows: unknown[]) => {
      let meta = readMeta(metaRequest.result);
      const storedOrder = orderRequest.result as ArchivePosition | undefined;
      const order = storedOrder ?? (mode === "readwrite" ? { instanceId: browserUuid(), order: 0 } : undefined);
      // An empty replacement has its own identity before any new chat allocates an order.
      if (!storedOrder && order) metaStore.put(order, ARCHIVE_ORDER);
      const instanceId = order?.instanceId;
      const currentCutoff = matchingClearCutoff(cutoffRequest.result, meta?.generation, instanceId);
      const cutoff = currentCutoff?.position;
      const intent = operation?.kind === "begin-deletion" ? operation : undefined;
      const existingDeletion = intent?.id === undefined
        ? undefined : meta?.pendingDeletions.find((pending) => pending.id === intent.id);
      const reservation = (reservations?.result as DeleteReservation[] | undefined)?.find(entry => entry.id === intent?.id);
      if (reservation && intent && (!sameTarget(reservation, intent) || (intent.confirmation &&
          (reservation.position.instanceId !== intent.confirmation.instanceId || reservation.position.order !== intent.confirmation.order)))) {
        throw new Error("Deletion confirmation does not match its reserved click");
      }
      const confirmation = reservation?.position ?? intent?.confirmation;
      const matches = intent && meta && intent.expectedGeneration === meta.generation &&
        (!intent.id || intent.id !== currentCutoff?.completedReservation?.id) &&
        (!confirmation?.deletionId || confirmation.deletionId === reservation?.id) &&
        (!confirmation || (confirmation.instanceId === instanceId && Number.isSafeInteger(confirmation.order) &&
          confirmation.order > (cutoff?.order ?? 0) && order && confirmation.order <= order.order));
      if (operation?.kind === "compat-clear" || (matches && !existingDeletion)) {
        const cleared = beginDeletion(meta, intent?.target ?? null, intent?.id ?? browserUuid());
        const newCutoff: ClearCutoff | undefined = confirmation && {
          generation: cleared.meta.generation, previousGeneration: intent?.expectedGeneration,
          ...(reservation ? { completedReservation: reservation } : {}),
          position: confirmation, targetSessionId: intent?.target?.sessionId,
          targetStart: reservation?.targetStart ?? (intent?.targetStart?.instanceId === confirmation.instanceId ? intent.targetStart : undefined),
        };
        if (newCutoff) {
          const positions = (starts?.result ?? []) as StartPosition[];
          metaStore.put(advanceSurvivors(positions, newCutoff, currentCutoff), START_POSITIONS);
        }
        const retained: ArchivedChat[] = [];
        for (const row of storedRows) {
          const chat = archiveRecord(row)?.chat;
          if (!chat || !newCutoff) continue;
          const surviving = retainedChat(chat, newCutoff);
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
        // The generation change also invalidates every competing reservation.
        metaStore.delete(DELETE_RESERVATIONS);
        metaStore.put(cleared.meta, ARCHIVE);
        done({ snapshot: snapshot(cleared.meta, retained, 0, newCutoff, instanceId), deletion: cleared.deletion });
        return;
      }

      let rows = storedRows;
      const initialize = meta === undefined;
      if (!meta) {
        if (rows.length) throw new Error("Browser archive metadata is missing");
        if (mode === "readonly") throw new UninitializedArchiveError("Browser archive has not been initialized");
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
        if (currentCutoff && operation.start) {
          const access = archiveSessionBoundary({ ...boundary, survivingStarts: currentCutoff.survivingStarts },
            operation.generation, operation.start, chat.id, chat.previousSessionId);
          if (access.kind !== "expired") {
            writable = retainedChat(chat, currentCutoff);
          }
        } else if (archiveAccepts(boundary, operation.generation, operation.start) &&
            chat.id !== currentCutoff?.targetSessionId) writable = chat;
      }
      let update: SavedChat | undefined;
      let hadPrevious = false;
      if (writable) {
        const normalized = normalizeChat(writable);
        if (!normalized || !isValidSavedChat(normalized)) throw new Error("Cannot save an invalid browser archive chat");
        const previous = chats.get(normalized.id);
        const merged = previous && normalized.turns.length ? mergeArchiveRow(previous.chat, normalized) : normalized;
        const content = chatContent(merged);
        if (merged.turns.length && previous?.content !== content) {
          update = merged;
          hadPrevious = previous !== undefined;
          chats.set(update.id, { chat: merged, content });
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
      const result = snapshot(meta, retained, skipped, currentCutoff, instanceId);
      if (mode === "readonly" && !instanceId) result.readOnlyWithoutInstance = true;
      done({ snapshot: result, deletion: existingDeletion ?? null });
    });
  }, database, mode);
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
  try {
    return (await archiveSnapshot()).snapshot;
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "QuotaExceededError") throw error;
    // Existing records can be displayed without writing an identity or running migration.
    try {
      return (await archiveSnapshot(undefined, undefined, "readonly")).snapshot;
    } catch (readError) {
      // A rollback left nothing to read. Keep the original reason migration failed.
      throw readError instanceof UninitializedArchiveError ? error : readError;
    }
  }
}

/** Cleanup receipts can still be read when the chats store is unavailable. */
export async function readArchiveDeletionState(
  whileReading?: (state: ArchiveDeletionState, chat?: SavedChat) => void,
  sessionId?: string,
): Promise<ArchiveDeletionState> {
  const db = await openOrderDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(sessionId ? [META, CHATS] : META, "readonly");
    const store = tx.objectStore(META);
    const archive = store.get(ARCHIVE);
    const order = store.get(ARCHIVE_ORDER);
    const row = sessionId ? tx.objectStore(CHATS).get(sessionId) : undefined;
    const cutoffRequest = store.get(CLEAR_CUTOFF);
    let state: ArchiveDeletionState;
    cutoffRequest.onsuccess = () => {
      try {
        const meta = readMeta(archive.result);
        if (!meta) throw new Error("Browser archive metadata is missing");
        const instanceId = order.result?.instanceId;
        const cutoff = matchingClearCutoff(cutoffRequest.result, meta.generation, instanceId);
        state = {
          [archiveObservation]: ++lastArchiveObservation,
          ...cutoffSnapshot(cutoff),
          ...(cutoff?.completedReservation ? { completedDeletionId: cutoff.completedReservation.id } : {}),
          ...(cutoff?.survivingStarts ? { survivingStarts: cutoff.survivingStarts } : {}),
          instanceId, generation: meta.generation,
          revision: meta.revision, pendingDeletions: meta.pendingDeletions,
        };
        // A competing delete cannot commit while this readonly transaction holds META.
        whileReading?.(state, row?.result ? archiveRecord(row.result)?.chat : undefined);
      } catch (error) { reject(error); }
    };
    tx.oncomplete = () => resolve(state);
    tx.onabort = () => reject(tx.error ?? new Error("Could not read pending archive deletions"));
  });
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
