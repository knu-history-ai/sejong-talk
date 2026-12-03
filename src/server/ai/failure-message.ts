/** Fixed public guidance; never include provider errors or unverified answer text. */
export function sejongFailureMessage(code: string): string {
  if (code === "LIMIT_EXCEEDED") {
    return "지금은 질문이 많이 모였구나. 잠시 뒤 다시 이야기해 주겠느냐?";
  }
  if (code === "UPSTREAM_TIMEOUT") {
    return "답변을 준비하는 데 시간이 오래 걸리는구나. 잠시 뒤 다시 물어 주겠느냐?";
  }
  return "지금은 답변을 전하기 어렵구나. 잠시 뒤 다시 이야기해 주겠느냐?";
}
