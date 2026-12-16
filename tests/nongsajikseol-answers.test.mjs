import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createBedrockAnswer, generateBedrockVoiceAnswer } from "../src/server/ai/bedrock-answer.ts";
import { loadTs } from "./helpers/load-ts.mjs";

const { generateSejongTurn } = loadTs("src/server/ai/index.ts");
const farm = "sejong_nongsajikseol_purpose";
const rain = "sejong_cheugugi_purpose";
const sun = "sejong_angbuilgu_principle";
const farmSource = "source_urihistory_nongsajikseol";
const rainSource = "source_urihistory_cheugugi_agriculture";
const sunSource = "source_urihistory_angbuilgu";
const introduction = "농사직설은 조선의 풍토에 맞는 농사 방법을 모은 책이란다.";
const reason = "우리 땅에 맞는 농사 방법을 널리 알리려고 반포했단다.";
const chronology = /1429년[^.]*편찬[^.]*1430년[^.]*반포/;
const rainAnswer = /측우기[^.]*강우량/;
const cases = [
  { question: "농사직설의 편찬 연도는 빼고 어떤 책인지 알려줘.", modelText: introduction, factIds: [farm], sourceIds: [farmSource] },
  { question: "농사직설을 반포한 이유가 뭐예요?", modelText: reason, factIds: [farm], sourceIds: [farmSource] },
  { question: "농사직설을 언제 반포했는지는 빼고 반포 목적만 알려줘.", modelText: reason, factIds: [farm], sourceIds: [farmSource] },
  { question: "농사직설은 어떤 책인가요, 앙부일구는 언제 만들었나요?", modelText: introduction, factIds: [farm], sourceIds: [farmSource] },
  { question: "앙부일구는 언제 만들었고 농사직설은 어떤 책인가요?", modelText: introduction, factIds: [farm], sourceIds: [farmSource] },
  { question: "농사직설은 어떤 책이고 언제 펴냈나요?", modelText: "1429년에 펴냈단다.", factIds: [farm], sourceIds: [farmSource], expected: [chronology] },
  { question: "농사직설은 1429년에 반포했나요?", modelText: "그래, 1429년에 반포했단다.", factIds: [farm], sourceIds: [farmSource], expected: [chronology] },
  {
    question: "측우기는 왜 만들었고 농사직설은 언제 반포했나요?",
    modelText: "측우기는 비의 양을 재려고 만들었고 농사직설은 1429년에 반포했단다.",
    factIds: [rain, farm], sourceIds: [rainSource, farmSource], expected: [chronology, rainAnswer],
  },
  {
    question: "농사직설의 편찬 시점과 반포 시점은? 그리고 앙부일구는 어떻게 시간을 알려주나요?",
    modelText: "앙부일구는 그림자를 이용해 시간을 알려 준단다.",
    factIds: [sun], sourceIds: [sunSource, farmSource], expected: [chronology, /앙부일구[^.]*그림자/],
  },
  {
    question: "훈민정음은 왜 만들었나요?",
    modelText: "백성이 자기 뜻을 쉽게 글로 적도록 만들었단다.",
    factIds: ["sejong_hunminjeongeum_purpose"], sourceIds: ["source_urihistory_hunminjeongeum"],
  },
];

function verify(item, answer) {
  assert.equal(answer.kind, "grounded");
  assert.deepEqual(answer.sources.map(source => source.id), item.sourceIds);
  if (item.expected) {
    for (const pattern of item.expected) assert.match(answer.text, pattern);
    assert.doesNotMatch(answer.text, /1429년에\s*(?:반포|펴냈)/);
  } else {
    assert.equal(answer.text, item.modelText);
  }
}

test("text and voice preserve non-date answers and resolve compound date questions", async t => {
  const directory = await mkdtemp(join(tmpdir(), "sejong-nongsajikseol-test-"));
  const previous = { USAGE_DB_PATH: process.env.USAGE_DB_PATH, USAGE_PROVIDER_PLANS: process.env.USAGE_PROVIDER_PLANS };
  process.env.USAGE_DB_PATH = join(directory, "ledger.sqlite");
  process.env.USAGE_PROVIDER_PLANS = JSON.stringify({ "ollama:llm_generation": { mode: "free", maxCostMicros: 0 } });
  t.after(async () => {
    globalThis.sejongUsageLedger?.close();
    delete globalThis.sejongUsageLedger;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  for (const item of cases) {
    await t.test(item.question, async t => {
      const draft = JSON.stringify({ kind: "grounded", text: item.modelText, factIds: item.factIds });
      t.mock.method(globalThis, "fetch", async (_url, options) => {
        assert.ok(JSON.parse(options.body).prompt.includes(item.question));
        return Response.json({ response: draft, prompt_eval_count: 20, eval_count: 10 });
      });
      const text = await generateSejongTurn({ request: { requestId: "nongsajikseol_test", text: item.question } });
      const input = { transcript: [{ role: "user", content: item.question }], signal: new AbortController().signal };
      const dependencies = { candidate: async () => ({ text: draft, usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } }) };
      const voice = await generateBedrockVoiceAnswer(input, dependencies);
      assert.equal(voice.serverStatus, "approved");
      assert.equal(text.status, "approved");
      verify(item, text.answer);
      verify(item, voice.answer);

      const spoken = [];
      for await (const piece of createBedrockAnswer(dependencies)(input)) spoken.push(piece);
      assert.deepEqual(spoken, [voice.answer.text]);
    });
  }
});
