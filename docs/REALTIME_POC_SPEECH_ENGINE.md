# 실시간 음성 PoC: Speech Engine 음성 연결·마이크·끼어들기

## Bedrock 백엔드 구간별 지연 (#127)

실제 Bedrock 모듈(`scripts/realtime-poc/bedrock-answer.mjs`)을 연결한 서버의 표준 출력에서
`"event":"bedrock_publication"`을 찾는다. `requestId` 한 건의 `timings`에 세 구간이 함께 기록된다.
아래는 형식 설명용 예시이며 실제 API 측정 결과가 아니다.

```json
{"event":"bedrock_publication","requestId":"voice_example","status":"approved","reason":null,"usage":null,"timings":{"retrievalMs":0.42,"bedrockMs":1234.56,"validationMs":0.18,"totalMs":1236.2}}
```

| 항목 | 측정 범위 |
|---|---|
| `retrievalMs` | 로컬 사료 로딩·복제 및 질문에 맞는 승인 사실 선택. 외부 검색 요청이 아님 |
| `bedrockMs` | 후보 답변 요청 시작부터 응답 또는 오류까지. 호출 내부에 재시도가 있으면 대기와 재시도 포함 |
| `validationMs` | JSON 파싱, 사실 ID·출처·길이 검사, 안전 안내 및 최종 상태 결정 |
| `totalMs` | 답변 생성 함수 진입부터 최종 결과까지. 입력 확인·프롬프트 준비 등 부가 처리 포함 |

`performance.now()` 단조 시계로 측정하며 단위는 ms, 소수 둘째 자리까지 반올림한다.
실행하지 않은 구간은 `null`이고, 실행했지만 매우 짧은 구간은 `0`일 수 있다.
실패·시간 초과·취소에도 실행한 구간의 경과 시간이 남으며 `status`와 `reason`을 함께 읽는다.
예를 들어 Bedrock 시간 초과 시 `bedrockMs`는 경과 시간이고 `validationMs`는 `null`이다.
`totalMs`는 세 구간의 단순 합과 다를 수 있다. STT·TTS·첫 소리·네트워크 전송/재생 시간은 포함하지 않는다.
질문·후보 답변·사료 원문·인증 정보는 이 로그에 추가하지 않는다.

모의 검증: `node --conditions=react-server --test tests/voice-timings.test.mjs`.
실제 측정은 해당 모듈이 연결된 배포본에서 질문 한 번을 보내고 publication 로그 한 줄을 수집한다.
고정 mock 답변 모드에서는 이 로그가 나오지 않는다. 배포 커밋·모델·성공/차단/실패 상태를 함께 기록한다.

담당: 이유진. 범위는 ElevenLabs Speech Engine 음성 연결, 마이크 입력, 끼어들었을 때 재생 멈춤입니다.
Bedrock 답변 생성은 정민님, 화면은 선영님(#93/PR #94), 한국어 설정과 지연 측정은 시연님(#95), AWS 서버·배포·통합은 민준님 담당입니다.

## 구조

```
브라우저 ──(WebRTC 음성)── ElevenLabs Speech Engine ──(WebSocket 글)── speech-engine-server.mjs ── 답변 생성기
  │  마이크 녹음·답변 재생                   STT·말 끝 감지·TTS·끼어들기 감지         사용자 말 → 답변 글 스트림        mock / Bedrock
  └─ POST /api/realtime-poc/token (Next) ── ElevenLabs 대화 토큰 발급 (API 키는 서버에만)
```

- **음성은 우리 서버를 지나지 않습니다.** 음성 인식·합성·재생은 ElevenLabs와 브라우저 SDK가 처리하고, 우리 서버는 글만 주고받습니다.
- **끼어들기:** 사용자가 답변 도중 말하면 ElevenLabs가 브라우저에 `interruption` 이벤트를 보냅니다. SDK는 이 이벤트를 받으면 재생을 멈추고(`output.interrupt()`) 듣는 중으로 돌아갑니다. 동시에 서버에는 새 `user_transcript`가 오고, SDK가 이전 답변의 `AbortSignal`을 abort해서 생성을 멈춥니다. 늦게 도착한 이전 답변 조각은 ElevenLabs가 버립니다(`event_id` 기준).
- 끼어들기 이벤트가 오려면 Speech Engine 설정의 `conversation.client_events`에 `interruption`과 `audio`가 있어야 합니다. `create-engine.mjs`가 이 값을 넣습니다.
- **듣기 준비:** WebRTC에서는 SDK의 `onConnect`가 엔진의 `conversation_initiation_metadata`보다 먼저 옵니다(SDK 1.32.1 `VoiceConversation.startSession`; WebSocket 연결과 달리 이 신호를 기다리지 않음). 그래서 연결 뒤에도 준비 신호가 올 때까지 화면을 '연결 중'으로 두고, 신호가 오면 '듣는 중'으로 바꿉니다. 신호가 4초 안에 오지 않으면 '듣는 중'으로 넘어가고 시험 화면에 "준비 신호 없음"을 표시합니다. 사용자 발화나 답변 이벤트가 먼저 오면 엔진이 준비된 것으로 봅니다.

## 끼어들 때 말 앞부분이 빠지는 문제 (1차 시험 11/17, PR #97 댓글)

답변 도중 말하면 "훈민정음을…"이 "인정음을…"·"신정함을…"처럼 앞소리가 빠지거나 바뀌었고, 첫 발화도 "…은 왜 훈민정음을"로 앞부분이 빠졌습니다. 확인한 원인 후보와 조치는 아래와 같습니다.

| 원인 후보 | 근거 | 조치 |
| --- | --- | --- |
| 엔진이 듣기 전에 '듣는 중'이 표시됨(첫 발화) | SDK 코드상 WebRTC `onConnect`가 준비 신호보다 먼저 옴 | 준비 신호까지 '연결 중' 유지(위 '듣기 준비') |
| 앞소리가 짧게 깎이면 고유명사가 비슷한 말로 바뀜 | 끼어들기 결과가 모두 "-정음"류로 바뀜 | 엔진 `asr.keywords`에 세종대왕·훈민정음 등 역사 용어 추가(`REALTIME_POC_ASR_KEYWORDS`로 변경) |
| 스피커로 답변이 나오는 동안 브라우저 에코 제거가 마이크 앞소리를 줄임 | 1차 시험이 노트북 스피커였음. 미확인 | 코드 변경 없음. 에코 제거를 끄면 답변 소리가 끼어들기로 잡힐 수 있어 유지. 2차 시험에서 스피커·이어폰을 나눠 비교 |
| 엔진이 끼어들기로 판단하기 전 음성을 인식에 쓰지 않음 | 3차 시험(11/25)에서 "…음을 언제 만드셨나요?"처럼 인식 결과가 "…"로 시작함. 엔진이 말 중간부터 받아 적었다는 표시. 엔진 설정에 이 판단 시간을 줄이는 항목은 없음 | 아래 '로컬 끼어들기' |

키워드는 **엔진 설정**이라 코드 배포만으로는 적용되지 않습니다. 배포 담당이 `--update=<기존 seng_ID> --apply`로 기존 엔진을 갱신해야 합니다. 배포 엔진에는 11/25 11:11(KST)에 키워드가 적용됐지만, 같은 날 3차 시험에서도 역사 용어 오인식이 있었습니다. 키워드만으로는 부족합니다.

### 로컬 끼어들기 (브라우저가 먼저 감지)

`src/features/realtime-voice/local-barge-in.ts`. 답변 재생 중 마이크 소리가 일정 크기 이상으로 150ms 넘게 이어지면, 엔진의 `interruption` 신호를 기다리지 않고 답변 소리를 바로 끕니다(SDK `setVolume`). 세종 목소리와 사용자 목소리가 겹치는 시간이 짧아져 에코 제거가 사용자 말을 덜 깎고, 사용자는 말을 꺼내자마자 답변이 멈춘 것으로 느낍니다.

- 문턱값: 마이크 크기(SDK `getInputVolume`, 0~1)가 `0.25` 이상이면서 답변 중 평소 크기(에코)보다 `0.12` 이상 커야 합니다.
- 에코와 사용자 목소리 구분: 답변 소리를 끄면 스피커 에코는 사라지지만 사용자 목소리는 남습니다. 소리를 끄고 0.3초 기다린 뒤 0.3초 동안 마이크를 다시 듣습니다.
  - 조용해졌으면 에코로 보고 바로 다시 켭니다. 그 크기를 에코로 기억해 같은 에코로는 다시 끄지 않습니다(조용해지면 기억한 크기도 천천히 내려갑니다).
  - 여전히 크면 사용자 목소리로 보고 엔진 신호를 기다립니다. 엔진이 늦어 다시 켜더라도 그 크기를 에코로 기억하지 않습니다.
  - 단, 이런 경우가 엔진 신호 없이 2번 연속되면 에코로 보고 기억합니다. 소리를 꺼도 에코가 남는 기기(출력이 늦은 블루투스, 음량을 바꿀 수 없는 브라우저)에서 답변이 계속 끊기지 않게 하기 위해서입니다.
- 엔진 신호를 기다리는 시간: 소리를 끈 뒤 1.5초 안에 엔진 끼어들기 신호가 없으면 다시 켭니다. 신호가 왔으면 엔진이 '듣는 중'으로 바꿀 때 되돌리고, 4초 안에 바뀌지 않아도 되돌립니다. 엔진 신호 없이 다시 켠 횟수는 '잘못 감지'로 셉니다.
- 대화 상태(듣는 중/답변 중)는 지금처럼 엔진 신호로만 바꿉니다. 로컬 감지는 소리만 조절합니다.
- 비교 시험: 주소 뒤 `?bargein=off`로 끄고, `?bargeinLevel=0.3`처럼 감지 크기를 바꿉니다. 블루투스 이어폰처럼 소리가 늦게 나오는 기기에서 에코를 목소리로 판단하면 `?bargeinSettle=600`처럼 기다리는 시간(ms, 0~1000)을 늘립니다. 실제 기기의 마이크 크기는 아직 측정하지 않았으므로 기본값은 시험 결과를 보고 조정합니다.
- 시험 화면 `/realtime-voice-test`의 '시험 기록'에 브라우저 감지 횟수·잘못 감지 횟수, 브라우저 감지 → 엔진 신호까지의 시간, "…"로 시작한 질문 수가 나옵니다.

## 파일

| 파일 | 역할 |
| --- | --- |
| `src/features/realtime-voice/voice-state.ts` | 화면 상태(`idle`·`listening`·`thinking`·`speaking`·`error` 등)와 오류 안내 문구. PR #94의 샘플 이벤트 이름에 맞춤 |
| `src/features/realtime-voice/speech-engine-client.ts` | 마이크 권한 확인 → 토큰 → SDK 연결. SDK 이벤트를 화면 상태로 바꾸고, 응답 지연과 끼어들기 시각을 기록 |
| `src/features/realtime-voice/local-barge-in.ts` | 답변 중 사용자 말을 브라우저에서 먼저 감지해 답변 소리를 줄임(로컬 끼어들기) |
| `src/features/realtime-voice/use-speech-engine-voice.ts` | 화면용 React 훅 `{ state, start, stop }`. 화면을 벗어나면(`pagehide`) 연결을 끊음 |
| `src/app/realtime-voice-test/page.tsx` | 연결 확인용 시험 화면. `REALTIME_POC_ENABLED=1`일 때만 열림 |
| `src/server/realtime-poc/token.ts`, `src/app/api/realtime-poc/token/route.ts` | 대화 토큰 발급. 같은 출처 요청만 받고, 분당 발급 수를 제한함 |
| `scripts/realtime-poc/speech-engine-server.mjs` | Speech Engine이 접속하는 WS 서버. JWT를 검증하고 답변을 스트리밍함 |
| `scripts/realtime-poc/answer-relay.mjs` | 답변 생성기 연결부(기본은 mock). 끼어들면 생성기를 멈춤 |
| `scripts/realtime-poc/create-engine.mjs` | 한국어(`ko`) Speech Engine 생성·갱신. 기본은 미리보기만 함 |

## 환경 변수 (이름만. 값과 키는 `.env.local`에만 두고 커밋하지 않습니다)

| 이름 | 필수 | 용도 |
| --- | --- | --- |
| `REALTIME_POC_ENABLED` | 필수 | `1`일 때만 시험 화면과 토큰 발급이 열림 |
| `ELEVENLABS_API_KEY` | 필수 | 토큰 발급, 엔진 생성, WS 서버의 JWT 검증 |
| `ELEVENLABS_SPEECH_ENGINE_ID` | 필수 | 엔진 생성 뒤에 얻는 `seng_...`. 없으면 WS 서버가 시작하지 않음 |
| `ELEVENLABS_VOICE_ID` | 선택 | 엔진 생성 때 `tts.voiceId`로 명시 전달. 없으면 ElevenLabs 기본값. 기존 Bill 음성을 쓰려면 Bill의 Voice ID를 넣음 |
| `REALTIME_POC_TTS_MODEL` | 선택 | 기본 `eleven_flash_v2_5` |
| `REALTIME_POC_ASR_KEYWORDS` | 선택 | 음성 인식 키워드(쉼표 구분). 비우면 기본 역사 용어(세종대왕·훈민정음·집현전 등) |
| `REALTIME_POC_ANSWER_MODULE` | 선택 | 비우면 mock 답변. 정민님 모듈 경로를 넣으면 실제 생성기 |
| `REALTIME_POC_WS_PORT` / `REALTIME_POC_WS_PATH` / `REALTIME_POC_DEBUG` | 선택 | 기본 `3001` / `/ws` / 꺼짐 |
| `REALTIME_POC_TOKENS_PER_MINUTE`, `ELEVENLABS_API_BASE_URL` | 선택 | 토큰 발급 제한(기본 분당 6회), API 주소 변경 |

## 실행 순서

WS 서버는 `ELEVENLABS_SPEECH_ENGINE_ID`가 있어야 시작하므로, 엔진을 먼저 만들고 서버를 실행합니다.

### A. 키 없이 하는 확인 (mock, 비용 없음)

실제 ElevenLabs에는 연결하지 않습니다. 상태 전이, 토큰 오류, WS 서버의 끼어들기 취소 동작만 확인합니다.

```
npm ci
npm test                  # 단위 테스트
npm run build
npm run test:http         # WS 서버 통합 테스트 포함. ElevenLabs 역할을 흉내 냄
```

### B. 실제 엔진으로 하는 시험 (유료 계정, 실행 전 담당과 확인)

1. `.env.local`에 `REALTIME_POC_ENABLED=1`, `ELEVENLABS_API_KEY`를 넣습니다.
2. 외부 주소를 엽니다: `cloudflared tunnel --url http://localhost:3001` → 출력된 `https://xxx.trycloudflare.com`을 기록합니다. 민준님이 공개 `wss://` 주소를 주면 터널 대신 그 주소를 씁니다.
3. 엔진을 만듭니다(엔진 생성·갱신은 담당과 확인한 뒤에만 `--apply`).
   - 설정 미리보기: `npm run realtime-poc:engine -- --ws-url=wss://xxx.trycloudflare.com/ws`
   - 실제 생성: 위 명령 끝에 `--apply`를 붙입니다. 출력된 `seng_...`를 `.env.local`의 `ELEVENLABS_SPEECH_ENGINE_ID`에 넣습니다.
   - 터널 주소가 바뀌면 새 `--ws-url=wss://.../ws`와 `--update=seng_... --apply`를 함께 지정합니다. `ws_url`뿐 아니라 `buildEngineConfig()`가 구성한 전체 설정(한국어, TTS, 이벤트, 보관 정책, 호출 제한 등)을 전달하므로 적용 전 미리보기로 확인합니다.
   - 미확인: 엔진 생성 시 ElevenLabs가 `ws_url`에 먼저 접속해 보는지는 확인하지 못했습니다. 생성이 서버 미실행으로 거절되면 서버를 임시 ID(`ELEVENLABS_SPEECH_ENGINE_ID=seng_placeholder`)로 먼저 띄운 뒤 다시 시도합니다.
4. WS 서버를 실행합니다: `npm run realtime-poc:server` (`REALTIME_POC_ANSWER_MODULE`이 비어 있으면 mock 답변)
   - 의존성 불러오기가 느린 PC에서는 "준비" 로그가 나오기까지 20초 넘게 걸릴 수 있습니다(Windows 11, Node 24.12.0에서 약 25초).
5. 다른 터미널에서 `npm run dev`를 실행하고 `http://localhost:3000/realtime-voice-test`에 접속합니다.
6. **대화 시작**을 누르고 마이크를 허용한 뒤 상태가 **'듣는 중'으로 바뀌면** 말합니다 → 답변을 듣습니다 → **답변 도중 다시 말합니다** → 재생이 멈추고 '듣는 중'으로 바뀌는지 확인합니다.
   - mock 답변은 끼어들기 시험을 하기 쉽도록 일부러 길게 만들었습니다.
   - 휴대폰에서 시험하려면 https가 필요합니다. 기존 안내처럼 Next에도 터널을 붙이고 `APP_ORIGIN=<터널 주소>`를 설정합니다.

## 측정값의 정의와 한계

- **`state.timing.lastResponseLatencyMs`:** 사용자 메시지(`user_transcript`) 이벤트가 온 시각부터 상태가 `speaking`으로 바뀐 이벤트까지입니다. 실제 말이 끝난 시각이나 첫 소리가 재생된 시각이 아닙니다. 말 끝 감지와 STT 지연, 오디오 재생 시작 지연은 포함되지 않았습니다.
- **끼어들기:** 기록하는 것은 `interruption` 이벤트가 도착한 시각입니다. 실제로 소리가 멈춘 시각은 측정하지 않았습니다. 이 둘은 같은 값이 아닙니다.
- **서버 기록:** WS 서버의 `event: "answer"` 기록은 서버 기준 첫 조각과 전체 시간입니다. 브라우저는 `state.conversationId`를 화면에 표시하지만, 서버 기록에 같은 값을 남기는 연결은 아직 없습니다.
- **`x-region`:** 이 Speech Engine 실시간 경로에서는 응답 헤더를 관측하거나 기록하지 않습니다. PR #101의 `x-region` 기록은 직접 HTTP TTS 요청에만 해당합니다. 엔진 연결에서 어느 요청의 헤더를 볼 수 있는지(토큰 발급 요청 응답, 엔진 생성 응답 등)와 대화 식별자(`conversation_id`) 연결은 아직 정하지 않았습니다.

## 다른 담당과 연결하는 지점

- **정민님(Bedrock):** 다음 형식의 모듈 하나만 만들면 됩니다. `REALTIME_POC_ANSWER_MODULE=<경로>`로 연결합니다.
  ```js
  export async function* answer({ transcript, signal }) {
    // transcript: [{ role: "user" | "agent", content }] — 마지막 항목이 이번 사용자 발화
    // signal: 사용자가 끼어들면 abort 됨 → Bedrock 스트림 요청에 그대로 전달
    for await (const text of bedrockStream(transcript, { signal })) yield text;
  }
  ```
  - 기존 답변 검증(출처·말투)은 이 함수 안에서 처리할지, 문장 단위로 처리할지 함께 정해야 합니다. 스트리밍 중 검증은 아직 정하지 않았습니다.
- **선영님(화면):** `useSpeechEngineVoice()`의 `state.phase`를 PR #94 상태에 그대로 연결합니다. `listening`→듣는 중, `thinking`→답변 준비 중, `speaking`→답변 중이고, `state.error`는 `VOICE_ERROR_MESSAGES`의 제목·안내에 맞춥니다. 대화 내용은 `state.lines`에 들어 있습니다.
- **시연님(#95):** 화면 기준 `사용자 메시지 이벤트 → 답변 상태 이벤트(ms)`(위 정의 참고, 실제 말 끝·첫 소리가 아님)와 끼어들기 횟수는 `state.timing`에, 서버 기준 첫 조각·전체 시간은 WS 서버의 JSON 기록(`event: "answer"`)에 남습니다. 두 기록 모두 원문과 키는 남기지 않습니다. 한국어 TTS 모델은 `REALTIME_POC_TTS_MODEL`로 바꿉니다.
- **민준님(AWS):** WS 서버는 Next와 별개인 Node 프로세스입니다. Next 라우트는 WebSocket 업그레이드를 받을 수 없습니다. 공개 `wss://` 주소와 `/ws` 경로를 열어 주고, 그 주소로 엔진의 `ws_url`을 갱신해야 합니다. 키는 서버 비밀 설정에만 둡니다.

## 안전 장치와 남은 일

- 토큰 발급은 `REALTIME_POC_ENABLED=1`일 때만 동작하고, 같은 출처 요청만 받으며, 분당 6회로 제한합니다(프로세스 단위).
- 엔진 설정은 대화 최대 300초, 동시 2개, 하루 50회, 음성 원본 비보관(`recordVoice: false`)입니다.
- WS 서버는 SDK의 `attach()`로 `X-Elevenlabs-Speech-Engine-Authorization` JWT를 검증합니다(`disableAuth` 사용 안 함).
- SDK import 전 즉시 시작을 잠그고, 종료·unmount·`pagehide` 때 시작 시도를 무효화합니다. 늦게 끝난 import는 마이크·토큰·세션을 열지 않고, 이전 시도의 이벤트는 화면 상태를 바꾸지 않습니다.
- WS 서버 `onError`와 엔진 생성·갱신 실패는 고정 오류 분류만 기록하며, 후자는 유효한 숫자 HTTP 상태(100–599)만 추가합니다. 임의 오류 메시지·객체·응답 본문은 출력하지 않습니다. 공개 배포에서는 SDK 상세 로그가 켜지지 않도록 `REALTIME_POC_DEBUG`를 끈 상태로 유지합니다.
- **미확인:** 다음 항목은 아직 실제 ElevenLabs 계정으로 시험하지 않았습니다. `language: "ko"` 수용 여부, `eleven_flash_v2_5` 한국어 음질, 실제 끼어들기 체감, iPhone Safari WebRTC.
- **남은 일:** SDK 2.75의 생성 요청에는 `auth.enable_auth` 항목이 없습니다. 엔진 ID만 아는 사람이 직접 대화를 시작하지 못하도록 대시보드에서 인증 필수를 켜야 하는지 확인이 필요합니다.
- 이 경로는 기존 사용량 장부(`USAGE_PROVIDER_PLANS`)를 거치지 않습니다. 비용은 엔진의 호출 제한과 ElevenLabs 콘솔에서 관리합니다. 정식 연결 때 장부 연동을 다시 검토합니다.

## 확인한 내용 (실제 키 없이)

- 단위 테스트: 상태 전이, 마이크 거부·장치 없음·http 접속, 토큰 오류 처리, 연결 중 종료, 오류 화면 유지, 토큰 발급 제한, 키 비노출.
- 통합 테스트(`tests/integration/realtime-poc-ws.test.mjs`): 실제 WS 서버를 띄우고 ElevenLabs 역할을 흉내 냈습니다. 서명 없는 접속과 다른 키로 서명한 접속은 거절됐고, ping/pong, 답변 스트리밍, **끼어들면 이전 답변이 멈추고 새 답변이 끝까지 오는 것**, 기록에 대화 원문·키가 없는 것을 확인했습니다.
