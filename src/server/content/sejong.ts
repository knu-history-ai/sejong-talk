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

const TIME_QUESTION = /언제|몇\s*(?:년|해|월|달|일)|어느\s*(?:해|달|날)|(?:만든|지은|지으신|펴낸|창제한|반포한)\s*(?:해|달|때)|며칠|연도|년도|시기|시점|날짜/u;
const DATE_MENTION = /[0-9]+\s*(?:년도?|월|일)/gu;
const PURPOSE_QUESTION = /왜|이유|목적|취지|(?:무엇을|누구를|누굴|누구)\s*위해/u;
const FOLLOW_UP_LEAD = /^(?:그럼|그러면|그렇다면|그리고)(?:\s*[,，]\s*|\s+)/u;
const ELLIPTICAL_EVENT = /^(?:창제|반포|공표|간행)(?:은|는)?요?[?？!.]?$/u;
const EVENT_WORD = "(?:창제|반포|공표|간행)";
const WHEN_WORD = String.raw`(?:언제|몇\s*(?:년|해|월|달|일)(?:에)?|어느\s*(?:해|달|날)(?:에)?|며칠(?:에)?)`;
const EVENT_FIRST = new RegExp(
  String.raw`^${EVENT_WORD}(?:(?:은|는|이|가|을|를)?\s*${WHEN_WORD}|(?:한|된)\s*(?:해|달|날|때)(?:(?:은|는|이|가|을|를)?\s*${WHEN_WORD})?)(?:\s*(?:했|하|됐|되|이|인|였|은|는|알려)[가-힣]*)?[?？!.]?$`,
  "u",
);
const TIME_FIRST = new RegExp(String.raw`^${WHEN_WORD}\s+${EVENT_WORD}(?:했|하|됐|되)[가-힣]*[?？!.]?$`, "u");

function withoutFollowUpLead(question: string): string {
  return question.trim().replace(FOLLOW_UP_LEAD, "");
}

function isChronologyFollowUp(question: string): boolean {
  const phrase = withoutFollowUpLead(question);
  return ELLIPTICAL_EVENT.test(phrase) || EVENT_FIRST.test(phrase) || TIME_FIRST.test(phrase);
}

function isHunminjeongeumTopic(question: string): boolean {
  const excludedTopic = /(?:훈민정음|한글)(?:(?:은|는|이|가|을|를)?\s*(?:말고|빼고|제외하고|대신|아니라)|(?:와|과)(?:는)?\s*(?:달리|다르게))/gu;
  return tokenize(question.replace(excludedTopic, " ")).includes("훈민정음");
}

function asksAboutTiming(question: string): boolean {
  const withoutDates = question.replace(DATE_MENTION, " ");
  return TIME_QUESTION.test(withoutDates)
    || (withoutDates !== question && !PURPOSE_QUESTION.test(question));
}

function hunminjeongeumDateFactIds(question: string, followsTiming = false): string[] {
  const creation = /창제|만들|만든|만드|지[었은어으]/u.test(question);
  const promulgation = /반포|공표|간행|공개|펴[낸냈내]|(?:널리|세상에)\s*알|(?:사람|백성)(?:들)?(?:한테|에게)\s*알려/u.test(question);
  const comparesEvents = creation && promulgation && /바로|같은\s*(?:해|달|날)|얼마\s*뒤|차이/u.test(question);
  const asksElapsedTime = promulgation && /(?:까지|사이).{0,12}(?:얼마|몇\s*(?:해|년)).{0,10}걸/u.test(question);
  const inheritsTiming = followsTiming && ELLIPTICAL_EVENT.test(withoutFollowUpLead(question));
  const asksForComparison = (comparesEvents || asksElapsedTime) && !PURPOSE_QUESTION.test(question);
  if (!asksAboutTiming(question) && !inheritsTiming && !asksForComparison) return [];

  if (creation === promulgation || asksElapsedTime) return HUNMINJEONGEUM_DATES;
  return [creation ? HUNMINJEONGEUM_CREATION : HUNMINJEONGEUM_PROMULGATION];
}

export function selectReviewedFactsForQuestion(
  knowledgeBase: SejongKnowledgeBase,
  question: string,
  maxFacts = 6,
  recentQuestions: readonly string[] = [],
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
  // A run of bare events can inherit a topic only from the previous explicit user question.
  let dateFactIds: string[] = [];
  if (isHunminjeongeumTopic(question)) {
    dateFactIds = hunminjeongeumDateFactIds(question);
  } else if (recentQuestions.length && isChronologyFollowUp(question)) {
    const topicIndex = recentQuestions.findLastIndex((previous) =>
      isHunminjeongeumTopic(previous) || !isChronologyFollowUp(previous));
    if (topicIndex >= 0 && isHunminjeongeumTopic(recentQuestions[topicIndex])) {
      const followsTiming = recentQuestions.slice(topicIndex).some(asksAboutTiming);
      dateFactIds = hunminjeongeumDateFactIds(question, followsTiming);
    }
  }
  const dateFacts = approvedFacts.filter((fact) => dateFactIds.includes(fact.id));
  // Bare event questions have no independent subject. Generic "반포" matches must
  // not introduce a different book when the previous topic is Hunminjeongeum.
  if (isChronologyFollowUp(question)) return dateFacts.slice(0, maxFacts);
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
