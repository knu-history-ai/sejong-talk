import "server-only";

import type { ApprovedTurn, FailedRequest, TurnRequest } from "../../contracts";
import { loadSejongKnowledgeBase, selectReviewedFactsForQuestion } from "../content/sejong";
import { parseAnswerDraftFromText, validateAnswerDraft } from "./answer";
import { requestOllamaCandidate, readOllamaConfig } from "./ollama-request";
import {
  buildSejongAnswerPrompt,
  buildSejongPromptInput,
  type RecentApprovedTurn,
} from "./prompt";
import {
  buildSejongTurnFingerprint,
  runCoordinatedSejongTurn as runCoordinatedSejongTurnWithGenerator,
  type RunCoordinatedSejongTurnOptions,
} from "./turn-runner";
import { getUsageLedger } from "../usage/runtime.ts";
import { sejongFailureMessage } from "./failure-message.ts";

export interface GenerateSejongTurnOptions {
  request: TurnRequest;
  recentConversation?: RecentApprovedTurn[];
  signal?: AbortSignal;
}

function failedTurn(requestId: string, error: unknown): FailedRequest {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error.code as FailedRequest["code"])
      : "UNAVAILABLE";
  const retryable =
    error && typeof error === "object" && "retryable" in error
      ? Boolean(error.retryable)
      : true;

  return {
    requestId,
    operation: "turn",
    status: "failed",
    code,
    message: sejongFailureMessage(code),
    retryable,
  };
}

export async function generateSejongTurn({
  request,
  recentConversation = [],
  signal,
}: GenerateSejongTurnOptions): Promise<ApprovedTurn | FailedRequest> {
  try {
    const knowledgeBase = await loadSejongKnowledgeBase();
    const reviewedFacts = selectReviewedFactsForQuestion(
      knowledgeBase,
      request.text,
    );
    const promptInput = buildSejongPromptInput({
      knowledgeBase,
      request,
      reviewedFacts,
      recentConversation,
    });
    const prompt = buildSejongAnswerPrompt(promptInput);
    const config = readOllamaConfig({
      OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
      OLLAMA_MODEL: process.env.OLLAMA_MODEL,
      OLLAMA_TIMEOUT_MS: process.env.OLLAMA_TIMEOUT_MS,
      OLLAMA_MAX_ATTEMPTS: process.env.OLLAMA_MAX_ATTEMPTS,
    });
    const candidate = await requestOllamaCandidate(prompt, config, fetch, signal);
    const answer = validateAnswerDraft(
      parseAnswerDraftFromText(candidate.text),
      promptInput,
    );

    return { requestId: request.requestId, operation: "turn", status: "approved", answer };
  } catch (error) {
    return failedTurn(request.requestId, error);
  }
}

export { buildSejongTurnFingerprint };

export async function runCoordinatedSejongTurn({
  generateTurn = generateSejongTurn,
  sessionId,
  ...options
}: Omit<RunCoordinatedSejongTurnOptions, "generateTurn" | "usage"> & { sessionId: string } &
  Partial<Pick<RunCoordinatedSejongTurnOptions, "generateTurn">>) {
  return runCoordinatedSejongTurnWithGenerator({
    ...options,
    generateTurn,
    usage: { ledger: getUsageLedger(), sessionId },
  });
}
