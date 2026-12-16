/** Client references select server-owned turns; they never supply model history. */
export interface ConversationContext {
  contextAnswerIds: string[];
  contextVoiceTurns?: { question: string; text: string }[];
}

export function isConversationContext(value: unknown): value is ConversationContext {
  if (!value || typeof value !== "object") return false;
  const context = value as ConversationContext;
  return Array.isArray(context.contextAnswerIds) && context.contextAnswerIds.length <= 100 &&
    context.contextAnswerIds.every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)) &&
    new Set(context.contextAnswerIds).size === context.contextAnswerIds.length &&
    (context.contextVoiceTurns === undefined || (Array.isArray(context.contextVoiceTurns) &&
      context.contextVoiceTurns.length <= 10 && context.contextVoiceTurns.every(turn =>
        turn && typeof turn.question === "string" && turn.question.length <= 4000 &&
        typeof turn.text === "string" && turn.text.length <= 4000)));
}
