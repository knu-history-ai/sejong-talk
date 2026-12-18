# 세종톡 음성 대화 UI

[전체 화면 4단계 비교](./screens.webp) · [구현용 SVG](../../public/images/voice-ui/voice-controls.svg) · [투명 PNG 시트](../../public/images/voice-ui/voice-controls@4x.png)

통합판 화면을 예시 문답으로 재현했습니다. 오른쪽은 구현할 시안입니다. 글로 질문, 음성 지연 측정, 기존 대화 기록은 유지합니다.

<img src="./overview.png" width="660" alt="시작 전, 연결 중, 대화 중, 종료 후의 기존 화면과 수정안 비교" />

## 적용할 곳

[ChatExperience.tsx](../../src/features/chat/ChatExperience.tsx)의 `question-mode`에서 기존 `VoiceQuestionMode`의 시작·종료 동작을 호출합니다. 상태 표시는 `conversation-heading`으로 옮깁니다. 좁은 화면에선 제목 바로 아래로 줄바꿈합니다. 휴대폰에서는 버튼까지 스크롤한 뒤에도 말할 차례를 확인할 수 있는지 점검합니다.

| 기존 phase | 같은 자리의 음성 버튼 | 제목 옆 |
| --- | --- | --- |
| 초기 화면 · `idle` | 음성 대화 시작 | 숨김 |
| `requestingMic` · `connecting` | 마이크 확인 중… · 연결 중… (비활성) | 숨김 |
| `listening` | 대화 종료 | 말씀해 주세요 |
| `thinking` | 대화 종료 | 답변 준비 중 |
| `speaking` | 대화 종료 | 세종대왕이 답하고 있어요 |
| `ending` → `ended` | 종료 중… (비활성) → 음성 대화 시작 | 숨김 |
| 권한 거부 · 연결 실패 | 기존 오류 안내 후 다시 시작 가능 | 숨김 |

- 시작을 눌렀을 때만 마이크 권한을 요청합니다. 기존 시작 조건과 중복 연결 방지를 유지합니다.
- 종료할 때는 기존 종료 함수를 호출합니다. 마이크가 해제되고 질문·답변은 화면에 남아야 합니다.
- 음성 처리, 글 입력, PTT, 지연 측정에는 손대지 않습니다. 이 브랜치에는 시안과 에셋만 있습니다.

## 아이콘 사용

![시작, 연결 중, 듣는 중, 답변 준비 중, 답변 중, 종료 순서의 아이콘](./icons.png)

작업 브랜치에서 아래 명령으로 새 아이콘 폴더만 가져올 수 있습니다.

```sh
git fetch origin codex/voice-ui-sprites
git restore --source=FETCH_HEAD -- public/images/voice-ui
```

```tsx
import { appPath } from "../../lib/app-scope";

<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
  <use href={appPath("/images/voice-ui/voice-controls.svg#start")} />
</svg>
```

`#start`, `#connecting`, `#end`는 버튼 글자색을 따릅니다. `#listening`, `#thinking`, `#speaking`은 각각 녹색, 주황색, 파란색입니다. 상태 문구는 `role="status"`에 한 개씩 표시합니다.

PNG를 쓸 경우 한 칸은 96×96px입니다. 24px로 표시할 때 `background-size: 144px 24px`을 사용합니다.

| 왼쪽부터 | start | connecting | listening | thinking | speaking | end |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 가로 위치 | 0 | -24px | -48px | -72px | -96px | -120px |

시작·종료 PNG는 흰색이므로 유색 버튼에 올립니다. 글자는 모두 실제 텍스트로 넣습니다.
