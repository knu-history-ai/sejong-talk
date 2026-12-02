import { useState } from "react";
import { mergeConversationTurns, type Conversation, type OrderedVoiceLine } from "./chat-history";
import { observeArchiveOrder, saveArchive, successorCutoff, turnSurvives, type ArchivePosition, type ArchiveSnapshot } from "./chat-history-v2";

type TurnReceipt = { ready: Promise<void>; order?: number };
export type PreviewTranscript = {
  readonly id: string;
  readonly archiveGeneration: string;
  readonly start: ArchivePosition;
  readonly sample: boolean;
  readonly previousSessionId?: string;
  appliedCutoff?: number;
  pendingSave?: Promise<ArchiveSnapshot>;
  readonly receipts: Map<number, TurnReceipt>;
};

function recordActivity(transcript: PreviewTranscript, orders: number[], onObserved: () => void) {
  const observed = observeArchiveOrder().catch(() => undefined);
  const reads = orders.map(order => {
    const prior = transcript.receipts.get(order);
    const receipt: TurnReceipt = {
      order: prior?.order,
      ready: observed.then(async position => {
        if (position?.instanceId === transcript.start.instanceId) receipt.order = position.order;
        else if (prior) {
          await prior.ready;
          receipt.order = prior.order;
        }
      }),
    };
    transcript.receipts.set(order, receipt);
    return receipt.ready;
  });
  void Promise.all(reads).then(onObserved);
}

/** Queue snapshots in capture order so a slower save cannot overwrite a later reply. */
export function persistPreviewTranscript(transcript: PreviewTranscript, history: Conversation[], voice: OrderedVoiceLine[]): Promise<ArchiveSnapshot> {
  const stamped = Promise.all(mergeConversationTurns(history, voice).map(async turn => {
    const receipt = turn.order === undefined ? undefined : transcript.receipts.get(turn.order);
    if (!receipt) return turn;
    await receipt.ready;
    return receipt.order === undefined ? turn : { ...turn, observedArchiveOrder: receipt.order };
  }));
  const previous = transcript.pendingSave;
  const write = async () => {
    await previous?.catch(() => undefined);
    const turns = await stamped;
    return saveArchive({
      id: transcript.id, previousSessionId: transcript.previousSessionId, sample: transcript.sample,
      title: turns[0]?.question.slice(0, 40) ?? "음성 대화", savedAt: new Date().toISOString(), turns,
    }, transcript.archiveGeneration, transcript.start);
  };
  transcript.pendingSave = write();
  return transcript.pendingSave;
}

export function useArchiveTurnVisibility(
  previewTranscript: { current: PreviewTranscript | null },
  archiveSnapshot: { current: ArchiveSnapshot | null },
  persist: (owner: PreviewTranscript) => Promise<ArchiveSnapshot>,
  onSaveError: () => void,
) {
  const [visibleOrders, setVisibleOrders] = useState<ReadonlySet<number> | null>(null);

  function showSurvivingTurns(transcript: PreviewTranscript, captured: Map<number, TurnReceipt>, cutoff: number) {
    const visible = new Set<number>();
    for (const [order, receipt] of captured) {
      if (transcript.receipts.get(order) === receipt && turnSurvives(receipt.order, cutoff)) visible.add(order);
    }
    setVisibleOrders(visible);
  }

  function saveSurvivors(owner: PreviewTranscript, cutoff: number) {
    const captured = new Map(owner.receipts);
    const pending = persist(owner);
    void pending.catch(() => {
      if (previewTranscript.current === owner && owner.pendingSave === pending) onSaveError();
    }).then(() => {
      if (previewTranscript.current === owner && owner.pendingSave === pending && owner.appliedCutoff === cutoff) {
        showSurvivingTurns(owner, captured, cutoff);
      }
    });
  }

  function applyTurnCutoff(owner: PreviewTranscript, cutoff: number) {
    if (owner.appliedCutoff === cutoff) return;
    owner.appliedCutoff = cutoff;
    // Hide deleted turns immediately and checkpoint the survivors for a direct reload.
    setVisibleOrders(new Set());
    saveSurvivors(owner, cutoff);
  }

  function markTurnActivity(orders: number[]) {
    const owner = previewTranscript.current;
    if (!owner || owner.sample) return;
    if (owner.appliedCutoff !== undefined) {
      setVisibleOrders(visible => {
        const next = new Set(visible);
        for (const order of orders) next.delete(order);
        return next;
      });
    }
    recordActivity(owner, orders, () => {
      const snapshot = archiveSnapshot.current;
      if (previewTranscript.current !== owner || !snapshot) return;
      const cutoff = successorCutoff(snapshot, owner.start, owner.previousSessionId);
      if (cutoff !== undefined) saveSurvivors(owner, cutoff);
    });
  }

  return { visibleOrders, setVisibleOrders, applyTurnCutoff, markTurnActivity };
}
