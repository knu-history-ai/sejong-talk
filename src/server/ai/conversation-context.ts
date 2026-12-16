import "server-only";
import type { ConversationContext } from "../../lib/conversation-context.ts";
import { MAX_COMPLETED_TURNS, MAX_RECENT_TURNS, type SessionHandle } from "../sessions/store.ts";

export function selectSessionContext(session: SessionHandle, context?: ConversationContext) {
  const ids = context && new Set(context.contextAnswerIds);
  return session.getRecentTurns(MAX_COMPLETED_TURNS).filter(turn => !context ||
    ids?.has(turn.answer.answerId) || context.contextVoiceTurns?.some(voice =>
      // The client voice transcript is only a selector. Never accept a fabricated answer.
      turn.answer.answerId.startsWith("voice_") && voice.question === turn.userText && voice.text === turn.answer.text))
    .slice(-MAX_RECENT_TURNS).map(({ userText, answer }) => ({ question: userText, answer }));
}
