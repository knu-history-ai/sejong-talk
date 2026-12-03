import "server-only";

import type { ApprovedTurn, FailedRequest, TurnRequest } from "../../contracts";
import { loadSejongKnowledgeBase, selectReviewedFactsForQuestion } from "../content/sejong";
import { parseAnswerDraftFromText, validateAnswerDraft } from "./answer";
import { BEDROCK_MODEL, requestBedrockCandidate } from "./bedrock-request";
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
import { getUsageLedger, runMeteredCall, usesTeamTextBedrock } from "../usage/runtime.ts";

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
    message:
      code === "LIMIT_EXCEEDED"
        ? "AI 답변 생성 사용량이 많습니다. 잠시 뒤 다시 시도해 주세요."
        : "AI 답변 생성 서비스를 사용할 수 없습니다.",
    retryable,
  };
}

async function requestTeamBedrockText(prompt: string, signal?: AbortSignal) {
  return runMeteredCall({ stage: "llm_generation", provider: "bedrock", model: BEDROCK_MODEL }, async report => {
    const candidate = await requestBedrockCandidate(prompt, { signal });
    const { inputTokens, outputTokens, totalTokens } = candidate.usage;
    report({
      ...(inputTokens === null ? {} : { inputTokens }),
      ...(outputTokens === null ? {} : { outputTokens }),
      ...(totalTokens === null ? {} : { totalTokens }),
    });
    return candidate;
  }, signal);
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
    const candidate = usesTeamTextBedrock()
      ? await requestTeamBedrockText(prompt, signal)
      : await requestOllamaCandidate(prompt, readOllamaConfig({
        OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
        OLLAMA_MODEL: process.env.OLLAMA_MODEL,
        OLLAMA_TIMEOUT_MS: process.env.OLLAMA_TIMEOUT_MS,
        OLLAMA_MAX_ATTEMPTS: process.env.OLLAMA_MAX_ATTEMPTS,
      }), fetch, signal);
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
