import { randomUUID } from "node:crypto";

import type { Answer } from "../../contracts";
import type { SejongPromptInput } from "./prompt";

export type AnswerKind = Answer["kind"];

export interface AnswerDraft {
  kind: AnswerKind;
  text: string;
  factIds: string[];
}

export interface ValidateAnswerDraftOptions {
  answerId?: string;
  maxTextLength?: number;
}

const ANSWER_KINDS = new Set<AnswerKind>([
  "grounded",
  "conversation",
  "insufficient",
  "fallback",
]);

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const withoutOpeningFence = trimmed.replace(/^```(?:json)?\s*/i, "");
  return withoutOpeningFence.replace(/\s*```$/i, "").trim();
}

export function parseAnswerDraftFromText(text: string): AnswerDraft {
  const stripped = stripJsonFence(text);
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error("LLM 응답에서 JSON 객체를 찾지 못했습니다.");
  }

  const parsed = JSON.parse(stripped.slice(start, end + 1)) as Partial<AnswerDraft>;
  if (
    !parsed.kind ||
    !ANSWER_KINDS.has(parsed.kind) ||
    typeof parsed.text !== "string" ||
    !Array.isArray(parsed.factIds) ||
    !parsed.factIds.every((factId) => typeof factId === "string")
  ) {
    throw new Error("LLM 응답 JSON이 답변 계약을 따르지 않습니다.");
  }

  return {
    kind: parsed.kind,
    text: parsed.text.trim(),
    factIds: [...new Set(parsed.factIds)],
  };
}

function fallbackAnswer(input: SejongPromptInput, answerId: string): Answer {
  return {
    answerId,
    kind: "fallback",
    text: "이번 답변은 확인을 마치지 못했구나. 준비된 자료로 확인할 수 있는 질문으로 다시 이야기해 보자.",
    factIds: [],
    sources: [],
    personaVersion: input.character.personaVersion,
    contentVersion: input.contentVersion,
  };
}

const NONGSAJIKSEOL_FACT_ID = "sejong_nongsajikseol_purpose";
const dateQuestion = /언제(?!나|든)|몇\s*(?:년|월|일)(?!\s*(?:동안|간))|(?:연도|년도|날짜|시점|시기)[은는이가을를도만]?\s*(?:$|뭐|무엇|어떻|어느|알려|말해|궁금|확인)/u;
const yearConfirmation = /\d{3,4}\s*년(?:\s*에\s*(?:(?:편찬|반포|간행|출간)[됐했되한]+|펴냈|나왔))?\s*(?:인가|나요|죠|이었나요|맞)/u;
const omitDate = /(?:(?:연도|년도|날짜|시점|시기)[은는을를]?|(?:언제|몇\s*년)[^,]{0,24}?[는은]지[는은]?)\s*(?:빼|말고|생략|제외|없이|(?:말하|알려주)지\s*(?:말|마))/u;

function asksForNongsajikseolDate(question: string): boolean {
  // A date cue for a different subject should not replace a book description.
  const clauses = question.split(/[.!?;\n]|[,，]?\s+(?:그리고|또한?)\s+|(?:[,，]|(?<=[고며]))\s+(?=[가-힣]+[은는이가]\s)/u);
  return clauses.some(clause => /농사\s*직설/u.test(clause) && !omitDate.test(clause)
    && (dateQuestion.test(clause) || yearConfirmation.test(clause)));
}

export function validateAnswerDraft(
  draft: AnswerDraft,
  input: SejongPromptInput,
  options: ValidateAnswerDraftOptions = {},
): Answer {
  const answerId = options.answerId ?? `answer_${randomUUID()}`;
  const maxTextLength = options.maxTextLength ?? 400;
  if (!draft.text || draft.text.length > maxTextLength) {
    return fallbackAnswer(input, answerId);
  }

  if (draft.kind === "grounded") {
    const factsById = new Map(input.reviewedFacts.map(fact => [fact.id, fact]));
    const facts = draft.factIds.flatMap(id => {
      const fact = factsById.get(id);
      return fact ? [fact] : [];
    });
    if (facts.length === 0) return fallbackAnswer(input, answerId);

    let text = draft.text;
    const book = factsById.get(NONGSAJIKSEOL_FACT_ID);
    if (book && asksForNongsajikseolDate(input.request.text.trim())) {
      if (!facts.includes(book)) facts.push(book);
      // Replace the whole draft so a compound sentence cannot retain the wrong chronology.
      // Keep the other topic's reviewed text and sources in the same answer.
      text = facts.map(fact => fact.text).join(" ");
    }
    const linkedSources = input.sources.filter(source => facts.some(fact => fact.sourceIds.includes(source.id)));
    if (text.length > maxTextLength || linkedSources.length === 0) return fallbackAnswer(input, answerId);

    return {
      answerId,
      kind: "grounded",
      text,
      factIds: facts.map(fact => fact.id),
      sources: linkedSources,
      personaVersion: input.character.personaVersion,
      contentVersion: input.contentVersion,
    };
  }

  return {
    answerId,
    kind: draft.kind,
    text: draft.text,
    factIds: [],
    sources: [],
    personaVersion: input.character.personaVersion,
    contentVersion: input.contentVersion,
  };
}
