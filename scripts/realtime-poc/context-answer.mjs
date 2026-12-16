// The app owns session validation, approved history and answer validation.
export function createContextAnswer({ url, secret, room, event, onResult, fetchImpl = fetch }) {
  return async function* answer({ transcript, signal }) {
    const text = transcript.at(-1)?.content?.trim();
    if (!text || signal.aborted) return;
    try {
      const response = await fetchImpl(url, { method: "POST", signal,
        headers: { "content-type": "application/json", authorization: "Bearer " + secret },
        body: JSON.stringify({ room, event, text }) });
      if (!response.ok) throw new Error("bridge_unavailable");
      const result = await response.json();
      if (signal.aborted || result.serverStatus === "cancelled") return;
      onResult?.(result);
      if (result.answer) yield result.answer.text;
      else if (result.blockReason !== "INVALID_INPUT") yield result.blockReason === "LIMIT_EXCEEDED"
        ? "지금은 질문이 많이 모였구나. 잠시 뒤 다시 이야기해 주겠느냐?"
        : "지금은 답변을 전하기 어렵구나. 잠시 뒤 다시 이야기해 주겠느냐?";
    } catch {
      if (!signal.aborted) yield "대화 연결을 확인하기 어렵구나. 음성 대화를 다시 시작해 주겠니?";
    }
  };
}
