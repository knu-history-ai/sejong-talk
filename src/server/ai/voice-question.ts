// Observed STT mistakes are clarification cues, never aliases for historical evidence.
const UNCERTAIN_NAME = /(?:^|[\s.!?…])(?:국민정은|고민\s*경험|현민정음)(?:은|는|을|를|이|의)?(?=\s|[.!?…]|$)/u;
const CREATION_QUESTION = /언제|이유|왜|만드|만들|창제/u;

export function needsHunminClarification(question: string): boolean {
  const text = question.normalize("NFC");
  if (/훈민정음|한글/u.test(text)) return false;
  return UNCERTAIN_NAME.test(text) && CREATION_QUESTION.test(text);
}

export const HUNMIN_CLARIFICATION = "혹시 훈민정음을 말한 것이니? 무엇이 궁금한지 다시 말해 주겠니?";

export function voiceInsufficientMessage(question: string, fallback: string): string {
  if (/훈민정음|한글/u.test(question) && /언제|몇\s*년|연도|시기|날짜|몇\s*월|며칠/u.test(question)) {
    return "훈민정음의 시기를 묻는구나. 지금 준비된 자료로는 그 시기를 확인하기 어렵단다. 궁금한 점을 조금 더 이야기해 주겠니?";
  }
  return fallback;
}
