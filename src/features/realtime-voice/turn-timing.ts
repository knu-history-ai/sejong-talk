export type MeasuredVoiceTurn = {
  number: number; eventId: number; occurrence: number; question: string;
  finalAt: number; micToFinalMs: number | null; audioDataMs: number | null; speakingMs: number | null;
};

// The input analyser samples levels locally. It never stores or uploads audio.
export function createTurnMeter(publish: (turn: MeasuredVoiceTurn) => void) {
  const occurrences = new Map<string, number>();
  let turn: MeasuredVoiceTurn | null = null;
  let lastVoice: number | null = null;
  let lastOutput: number | null = null;
  let ambiguousAudio = false;
  let acceptingAudio = false;
  const update = () => { if (turn) publish({ ...turn }); };
  return {
    input(level: number, at: number) {
      if (level > 0.04) lastVoice = at;
    },
    question(text: string, eventId: number | undefined, at: number) {
      if (eventId === undefined || !Number.isSafeInteger(eventId) || eventId < 0 || eventId <= (turn?.eventId ?? -1)) return;
      const normalized = text.trim().normalize("NFC");
      const occurrence = (occurrences.get(normalized) ?? 0) + 1;
      occurrences.set(normalized, occurrence);
      ambiguousAudio = lastOutput !== null && at - lastOutput < 350;
      acceptingAudio = true;
      turn = { number: (turn?.number ?? 0) + 1, eventId, occurrence, question: normalized, finalAt: at,
        micToFinalMs: lastVoice !== null && at - lastVoice < 8000 ? Math.round(at - lastVoice) : null,
        audioDataMs: null, speakingMs: null };
      lastVoice = null;
      update();
    },
    speaking(at: number) {
      if (acceptingAudio && turn && !ambiguousAudio && turn.speakingMs === null) {
        turn.speakingMs = Math.round(at - turn.finalAt); update();
      }
    },
    output(at: number) {
      lastOutput = at;
      if (acceptingAudio && turn && !ambiguousAudio && turn.audioDataMs === null) {
        turn.audioDataMs = Math.round(at - turn.finalAt); update();
      }
    },
    interrupt() { acceptingAudio = false; },
  };
}
