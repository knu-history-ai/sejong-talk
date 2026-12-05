// Independent expectations: do not import answers or source data from the app.
export const fixed = {
  question: "훈민정음은 왜 만들었나요?",
  answerCore: [
    "한자로는 백성들이 자기 생각을 글로 나타내기 어려웠단다.",
    "누구나 쉽게 익혀 날마다 쓸 수 있는 글자를 만들고자 했지.",
  ],
  source: {
    title: "훈민정음 서문과 창제 취지",
    url: "https://www.hangeul.go.kr/webzine/201705/sub1_2.html",
  },
  voiceQuestion: "글자를 만들어 누구한테 도움이 됐나요?",
  voiceAnswer: "백성이 쉽게 글을 익혀 자기 뜻을 펼 수 있도록 만들었단다.",
};

// This question does not match #114's fixed-answer questions. Its fact is
// already approved on the base branch, independently of PR #125.
export const typed = {
  question: "훈민정음 창제 목적을 알려주세요.",
  fact: {
    id: "sejong_hunminjeongeum_purpose",
    topic: "훈민정음 한글 창제 목적",
    text: "세종은 백성들이 자기 뜻을 쉽게 글로 적을 수 있도록 훈민정음을 만들었다.",
    sourceId: "source_urihistory_hunminjeongeum",
  },
  answer: "백성이 자기 뜻을 쉽게 글로 적을 수 있도록 훈민정음을 만들었단다.",
  source: {
    id: "source_urihistory_hunminjeongeum",
    title: "훈민정음",
    institution: "국사편찬위원회 우리역사넷",
    url: "https://contents.history.go.kr/mobile/kc/view.do?levelId=kc_r300900",
  },
};
