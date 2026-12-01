import characterData from "../../../data/characters/sejong/character.json" with { type: "json" };
import factData from "../../../data/characters/sejong/facts.json" with { type: "json" };
import sourceData from "../../../data/characters/sejong/sources.json" with { type: "json" };
import exampleData from "../../../data/characters/sejong/examples.json" with { type: "json" };

import type { Character, Fact, PromptExample, Source, SourceView } from "../../contracts";

export interface SejongKnowledgeBase {
  character: Character;
  facts: Fact[];
  sources: Source[];
  promptExamples: PromptExample[];
  contentVersion: string;
}

const DEFAULT_CONTENT_VERSION = "sejong-content-v1";
const HUNMINJEONGEUM_CREATION = "sejong_hunminjeongeum_creation_year";
const HUNMINJEONGEUM_PROMULGATION = "sejong_hunminjeongeum_promulgation_year";
const HUNMINJEONGEUM_DATES = [HUNMINJEONGEUM_CREATION, HUNMINJEONGEUM_PROMULGATION];

export async function loadSejongKnowledgeBase(): Promise<SejongKnowledgeBase> {
  const character = structuredClone(characterData) as Character;
  const facts = structuredClone(factData) as Fact[];
  const sources = structuredClone(sourceData) as Source[];
  const promptExamples = structuredClone(exampleData) as PromptExample[];

  return {
    character,
    facts,
    sources,
    promptExamples,
    contentVersion: DEFAULT_CONTENT_VERSION,
  };
}

function tokenize(text: string): string[] {
  const tokens = text
    .toLowerCase()
    .split(/[^0-9a-z가-힣]+/u)
    .map((token) => token.replace(/(?:에서는|에서도|에게서|으로부터|으로는|에서|으로|에게|부터|까지|은|는|이|가|을|를|의|에|와|과|도|만)$/u, ""))
    .filter((token) => token.length >= 2);
  // Normalize only known topic aliases and question cues; keep unrelated words intact.
  if (tokens.includes("한글")) tokens.push("훈민정음");
  if (tokens.includes("훈민정음")) tokens.push("한글");
  if (/(?:왜|이유|목적)/u.test(text)) tokens.push("목적");
  return [...new Set(tokens)];
}

function scoreFact(questionTokens: string[], fact: Fact): number {
  const haystack = `${fact.topic} ${fact.text}`.toLowerCase();
  return questionTokens.reduce(
    (score, token) => score + (haystack.includes(token) ? 1 : 0),
    0,
  );
}

function hunminjeongeumDateFactIds(question: string): string[] {
  const creation = /창제|만들|만든|만드|지었|지은/u.test(question);
  const promulgation = /반포|공표|간행|펴[낸냈내]|널리\s*알|알려\s*(?:줬|주었|주셨|졌)/u.test(question);
  const withoutDates = question.replace(/[0-9]+\s*(?:년도?|월|일)/gu, " ");
  const asksWhen = /언제|몇\s*(?:년|월|일)|(?:어느|만든|펴낸|창제한|반포한)\s*해|며칠|연도|년도|시기|날짜/u.test(withoutDates);
  const mentionsDate = withoutDates !== question;
  const asksWhy = /왜|이유|목적|취지|무엇을\s*위해/u.test(question);
  const comparesTiming = creation && promulgation && /바로|같은\s*(?:해|달|날)|얼마\s*뒤|차이/u.test(question);
  const asksForTime = asksWhen || (!asksWhy && (mentionsDate || comparesTiming));
  if (!asksForTime) return [];

  if (creation === promulgation) return HUNMINJEONGEUM_DATES;
  return [creation ? HUNMINJEONGEUM_CREATION : HUNMINJEONGEUM_PROMULGATION];
}

export function selectReviewedFactsForQuestion(
  knowledgeBase: SejongKnowledgeBase,
  question: string,
  maxFacts = 6,
): Fact[] {
  const questionTokens = tokenize(question);
  if (questionTokens.length === 0) {
    return [];
  }

  const approvedFacts = knowledgeBase.facts.filter(
    (fact) =>
      fact.characterId === knowledgeBase.character.id &&
      fact.reviewStatus === "approved",
  );
  const dateFactIds = questionTokens.includes("훈민정음") ? hunminjeongeumDateFactIds(question) : [];
  const dateFacts = approvedFacts.filter((fact) => dateFactIds.includes(fact.id));
  // Keep chronology cards out of generic matches for purpose and letter-count questions.
  const topicFacts = approvedFacts
    .filter((fact) => !HUNMINJEONGEUM_DATES.includes(fact.id))
    .map((fact) => ({ fact, score: scoreFact(questionTokens, fact) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.fact.id.localeCompare(b.fact.id))
    .map(({ fact }) => fact);
  return [...dateFacts, ...topicFacts].slice(0, maxFacts);
}

export function findSourceViewsForFacts(
  knowledgeBase: SejongKnowledgeBase,
  facts: Pick<Fact, "sourceIds">[],
): SourceView[] {
  const sourceIds = new Set(facts.flatMap((fact) => fact.sourceIds));
  return knowledgeBase.sources
    .filter((source) => sourceIds.has(source.id))
    .map(({ id, title, institution, url }) => ({ id, title, institution, url }));
}

export function findFactsById(
  knowledgeBase: SejongKnowledgeBase,
  factIds: string[],
): Fact[] {
  const requested = new Set(factIds);
  return knowledgeBase.facts.filter((fact) => requested.has(fact.id));
}
