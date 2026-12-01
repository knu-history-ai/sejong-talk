import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const base = new URL(process.env.BASE_URL || "http://127.0.0.1:3000");
assert.ok(
  base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
    && !base.username && !base.password,
  "BASE_URL에는 로컬 개발 서버의 http 주소를 지정하세요.",
);
const playwrightModule = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(playwrightModule ? pathToFileURL(playwrightModule).href : "playwright");

const textQuestion = "훈민정음은 왜 만들었나요?";
const voiceQuestion = "글자를 만들어 누구한테 도움이 됐나요?";
const voiceAnswer = "백성이 쉽게 글을 익혀 자기 뜻을 펼 수 있도록 만들었단다.";
const sourceTitle = "훈민정음 서문과 창제 취지";
const sourceUrl = "https://www.hangeul.go.kr/webzine/201705/sub1_2.html";

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const context = await browser.newContext();
  const unexpectedRequests = [];
  let sourceNavigations = 0;
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.href === sourceUrl && route.request().isNavigationRequest()) {
      sourceNavigations += 1;
      // Check the popup destination without contacting the remote source.
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<h1>모의 사료 원문</h1>" });
    }
    if (url.origin === base.origin && !url.pathname.startsWith("/api/")) {
      return route.continue();
    }
    unexpectedRequests.push(url.pathname);
    return route.abort();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const response = await page.goto(new URL("/realtime-poc?sample=1", base.origin).href);
  assert.ok(response?.ok(), "REALTIME_POC_ENABLED=1로 #114 통합 화면의 개발 서버를 실행하세요.");
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  const enterConversation = async () => {
    await button("세종대왕 만나기").click();
    await page.getByText("예시 대화", { exact: true }).waitFor();
  };

  await enterConversation();
  const conversation = page.getByRole("region", { name: "세종대왕과 이야기하기" });
  const textTurn = conversation.locator(".conversation-turn").filter({ hasText: textQuestion });
  await page.getByRole("textbox", { name: "이어서 궁금한 점을 물어보세요" }).fill(textQuestion);
  await button("질문 보내기").click();
  await textTurn.getByText(textQuestion, { exact: true }).waitFor();
  const sourceButton = button("이 이야기의 출처 보기", textTurn);
  await sourceButton.waitFor();
  const textAnswer = await textTurn.locator(".answer-bubble p").innerText();
  assert.ok(textAnswer.trim());

  await button("말로 질문").click();
  const voicePanel = page.getByRole("region", { name: "음성 대화" });
  await button("대화 시작", voicePanel).click();
  await voicePanel.getByRole("status").getByText("듣는 중", { exact: true }).waitFor();
  await voicePanel.getByRole("textbox", { name: "모의 음성 질문 내용" }).fill(voiceQuestion);
  await button("음성 이벤트 보내기", voicePanel).click();
  await conversation.getByText(voiceQuestion, { exact: true }).waitFor();
  await conversation.getByText(voiceAnswer, { exact: true }).waitFor();

  await sourceButton.click();
  assert.equal(await sourceButton.getAttribute("aria-expanded"), "true");
  await textTurn.getByText(sourceTitle, { exact: true }).waitFor();
  const sourceLink = textTurn.getByRole("link", { name: "원문 보기", exact: true });
  assert.equal(await sourceLink.getAttribute("href"), sourceUrl);
  const [popup] = await Promise.all([page.waitForEvent("popup"), sourceLink.click()]);
  await popup.waitForURL(sourceUrl);
  await popup.getByRole("heading", { name: "모의 사료 원문", exact: true }).waitFor();
  await popup.close();

  await button("세종톡 소개 화면").click();
  const homeConfirmation = page.getByRole("dialog", { name: "첫 화면으로 돌아갈까요?" });
  await button("보관하고 돌아가기", homeConfirmation).click();
  await button("세종대왕 만나기").waitFor();
  await page.reload();
  await enterConversation();
  await button("이전 대화").click();
  const history = page.getByRole("dialog", { name: "이전 대화" });
  await history.getByRole("button").filter({ hasText: textQuestion }).click();
  const turns = history.getByRole("article");
  await turns.first().waitFor();
  assert.equal(await turns.count(), 2);
  await turns.nth(0).getByText(textQuestion, { exact: true }).waitFor();
  await turns.nth(0).getByText(textAnswer, { exact: true }).waitFor();
  assert.equal(await turns.nth(0).getByRole("link", { name: "원문 보기", exact: true }).getAttribute("href"), sourceUrl);
  await turns.nth(1).getByText(voiceQuestion, { exact: true }).waitFor();
  await turns.nth(1).getByText(voiceAnswer, { exact: true }).waitFor();

  assert.equal(sourceNavigations, 1);
  assert.deepEqual(unexpectedRequests, [], "Unexpected API or external requests");
  assert.deepEqual(errors, [], "Uncaught browser errors");
  console.log("PASS: 글 질문 → 모의 음성 → 출처 탭 → 홈 복귀 → 새로고침 후 이전 대화");
} finally {
  await browser.close();
}
