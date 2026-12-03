import { useState } from "react";
import { mergeConversationTurns, type Conversation, type OrderedVoiceLine } from "./chat-history";
import { observeArchiveOrder, observeReceivedTurnOrder, saveArchive, turnSurvives, type ArchivePosition, type ArchiveSnapshot } from "./chat-history-v2";

type TurnReceipt = { ready: Promise<number>; order?: number };
export type PreviewTranscript = {
  readonly id: string;
  readonly archiveGeneration: string;
  readonly start: ArchivePosition;
  readonly sample: boolean;
  readonly previousSessionId?: string;
  pendingSave?: Promise<ArchiveSnapshot>;
  readonly receipts: Map<number, TurnReceipt>;
};

/** Capture the turn's place relative to deletes at the time of the event, before waiting on any other write. */
export function markTurnActivity(
  transcript: PreviewTranscript, orders: readonly number[], receivedTurn?: { knownCutoff?: number },
) {
  if (!orders.length) return Promise.resolve(true);
  const knownOrderAtDelivery = receivedTurn?.knownCutoff ?? transcript.start.order;
  const observed = (receivedTurn ? observeReceivedTurnOrder() : observeArchiveOrder()).then(position => {
    if (position?.instanceId !== transcript.start.instanceId) throw new Error("Browser archive changed");
    return position.order;
  });
  for (const order of orders) {
    const prior = transcript.receipts.get(order);
    // A clear already observed by this transcript precedes this event, even if
    // the question predates it. A later clear must never advance this fallback.
    const ready = observed.catch(async () => Math.max(knownOrderAtDelivery, await prior?.ready ?? transcript.start.order));
    const receipt: TurnReceipt = { ready };
    transcript.receipts.set(order, receipt);
    void ready.then(value => { receipt.order = value; }, () => {});
  }
  return observed.then(() => true, () => false);
}

/** Serialize immutable event snapshots. A Home save can retry the same turn IDs and receipts. */
export function persistPreviewTranscript(transcript: PreviewTranscript, history: Conversation[], voice: OrderedVoiceLine[]): Promise<ArchiveSnapshot> {
  const captured = mergeConversationTurns(history, voice).map(turn => ({
    turn, receipt: turn.order === undefined ? undefined : transcript.receipts.get(turn.order),
  }));
  const previous = transcript.pendingSave;
  const write = async () => {
    await previous?.catch(() => undefined);
    const turns = await Promise.all(captured.map(async ({ turn, receipt }) =>
      receipt ? { ...turn, observedArchiveOrder: await receipt.ready } : turn));
    return saveArchive({
      id: transcript.id, previousSessionId: transcript.previousSessionId, sample: transcript.sample,
      title: turns[0]?.question.slice(0, 40) ?? "음성 대화", savedAt: new Date().toISOString(), turns,
    }, transcript.archiveGeneration, transcript.start);
  };
  transcript.pendingSave = write();
  return transcript.pendingSave;
}

export function useArchiveTurnVisibility() {
  const [visibleOrders, setVisibleOrders] = useState<ReadonlySet<number> | null>(null);
  function applyTurnCutoff(owner: PreviewTranscript, cutoff: number) {
    const visible = new Set<number>();
    for (const [order, receipt] of owner.receipts) {
      if (turnSurvives(receipt.order, cutoff)) visible.add(order);
    }
    setVisibleOrders(visible);
  }
  return { visibleOrders, setVisibleOrders, applyTurnCutoff };
}
