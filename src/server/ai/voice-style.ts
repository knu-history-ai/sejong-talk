// A conservative guard for common model drift, not a complete Korean grammar checker.
// Match endings at word/sentence boundaries, not syllables inside words such as '필요'.
const POLITE_ENDING = /(?:습니다|습니까|입니다|입니까|드립니다|드릴까요|세요|셔요|실래요|가요|일까요|할까요|볼까요|해요|돼요|나요|어요|아요|줘요|이에요|예요|네요|군요|거든요|지요|죠|게요)(?=$|[\s.!?…。！？,，"'”’」)\]])/u;
const WRITING_REQUEST = /(?:적어|써|쓰고|적고|입력해|작성해|타이핑해)\s*(?:주|줄|줘|보|볼|봐|라)|(?:입력|작성|타이핑)\s*(?:하렴|하거라|해라)|(?:글|문자|텍스트)로\s*(?:알려|보내)/u;

export const VOICE_STYLE_FALLBACK = "질문을 조금 더 자세히 말해 주겠니? 함께 다시 이야기해 보자.";

export function hasVoiceStyleViolation(text: string): boolean {
  return POLITE_ENDING.test(text.normalize("NFC")) || WRITING_REQUEST.test(text.normalize("NFC"));
}
