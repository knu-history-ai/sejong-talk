# PR114·PR123 통합 확인 (#8)

## 통합한 코드

2026-12-02에 `origin/dev`의 `4899e4c`에서 `feat/8-poc-integration`을 만들고 아래 두 PR의 변경만 반영했다. 원본 PR은 병합하거나 승인하지 않았다.

| 입력 | 반영한 head | 통합 커밋 | 내용 |
| --- | --- | --- | --- |
| [PR114](https://github.com/knu-history-ai/sejong-talk/pull/114) | `e377ff5fb76205107fed428b3215416d8496b6cf` | `42a67ce` | 음성·텍스트 화면 전환, 대화 기록과 삭제, 최신 다중 탭 수정 |
| [PR123](https://github.com/knu-history-ai/sejong-talk/pull/123) | `fb9f230da0b471dd09b8189591edbe7e5e716fc1` | `6b5ca23` | 로컬 끼어들기 감지, 잘못 감지한 에코 복구, 같은 답변의 감지·엔진 신호만 지연 계산 |

충돌 없이 반영했으며, 공통 `voice-state.ts`에 두 PR의 변경이 모두 남아 있다. 서버 운영 설정, 엔진 설정과 ASR 키워드는 변경하지 않았다. 코드 통합은 실제 배포나 PoC 완료를 뜻하지 않는다.

## 로컬에서 실행한 확인

사용자가 이번 통합에 한해 유료 API·실제 마이크·게임·GPU 없이 모의 테스트 실행을 허용했다.

| 확인 | 결과 |
| --- | --- |
| `npm test` | 387개 통과, 실패 0개 |
| ESLint (`private/**` 제외) | 오류 0개, 경고 1개 |
| TypeScript `noEmit` (`private` 제외 설정) | 통과 |
| `npm run build` | CPU 빌드 통과. 로컬 보존 사본인 `private`만 임시로 TypeScript 대상에서 제외한 후 원래 설정으로 복원 |
| `node --test --test-concurrency=1 tests/integration/*.test.mjs` | HTTP/WS 5개 통과, 실패 0개 |
| `git diff --check` | 통과 |

처음 `npm run test:http`를 실행했을 때는 production 서버에 필요한 `.next/server/preview-props.json`이 없어 2개가 시작 단계에서 실패했다. 이어진 기본 빌드는 `private`의 과거 소스 사본을 타입 검사해 실패했다. 로컬 사본만 임시 제외한 빌드가 성공한 뒤 위 HTTP/WS 검사를 순서대로 실행해 모두 통과했다. 저장소의 검사 설정은 이 문제 때문에 수정하지 않았다.

린트 경고는 PR114의 `src/features/chat/ChatExperience.tsx` 733행 효과 함수에서 `activeStop` 의존성이 빠졌다는 내용이다. 담당자 검토 대상으로 남겼으며 통합 과정에서 화면 동작을 임의로 수정하지 않았다.

단위 검사는 모의 상태·이벤트와 기존 회귀 검사를 포함한다. HTTP/WS 검사는 로컬 서버에서 세션 소유권·종료·취소, 스트리밍 응답과 끼어들기 취소, 오류 다음 정상 질문 처리를 확인했다. 실제 브라우저 UI 조작·마이크 인식·Haiku/ElevenLabs 실호출·모바일·스피커 에코는 확인하지 않았다. 게임 실행 및 CUDA/GPU 검증도 하지 않았다.

## 배포 후 담당자 확인

원본 PR114와 PR123의 최신 수정본에는 아직 승인 리뷰가 없다. 이전 커밋에 대한 수정 요청과 최신 수정본의 상태를 구분해 재검토한다. 기능 PR은 승인과 필수 CI 후 dev에 반영하고, 배포는 CONTRIBUTING.md의 dev → main 절차를 따른다.

- 선영(#105): 음성·텍스트 전환, 이전 기록, 전체 삭제 중 다른 탭의 새 대화 보호, 모바일 시작·종료를 실제 브라우저에서 확인한다.
- 유진(#96): 스피커/이어폰 × 기본 로컬 끼어들기/`?bargein=off`를 비교한다. 말 앞부분 잘림, 에코에 의한 반복 음소거, 잘못 감지 후 음량 복구와 다음 질문 처리를 기록한다. 블루투스와 iPhone Safari는 별도로 확인한다.
- 시연(#8·#89): 리뷰·CI 후 배포 후보와 복구 준비를 확인하고, 배포된 정확한 버전·시험 주소·환경과 확인 결과를 남긴다. ASR 정확도, 지연과 음질의 실제 평가는 모의 검사와 분리한다.

## 별도로 남은 수정본 (조회 시점 기준)

아래 작업본은 이미 PR로 올라와 있다. 이번 두 PR의 모의 검사를 시작하는 데 포함하지 않았으며, 새 작업본 제출을 기다린다는 뜻은 아니다.

| 담당 | PR | 상태와 다음 확인 |
| --- | --- | --- |
| 정민 | [120](https://github.com/knu-history-ai/sejong-talk/pull/120) | Draft. 음성 AI 일시 오류 재시도와 실패 안내 검토 |
| 정민 | [121](https://github.com/knu-history-ai/sejong-talk/pull/121) | Draft. 되묻기 답변의 세종 말투와 발화 안내 검토 |
| 정민 | [122](https://github.com/knu-history-ai/sejong-talk/pull/122) | Draft. 역사 용어 오인식 되묻기 검토. PR125의 연도 근거와 함께 확인 필요 |
| 민준 | [125](https://github.com/knu-history-ai/sejong-talk/pull/125) | Open. 훈민정음 창제·반포 근거 구분. PR122와 겹치는 답변 코드·기대값 조정 필요 |
| 민준 | [126](https://github.com/knu-history-ai/sejong-talk/pull/126) | Draft. 브라우저 통합 검사. PR114의 이전 버전 기준이므로 최신 통합본으로 재확인 필요 |
| 정민 | [128](https://github.com/knu-history-ai/sejong-talk/pull/128) | Draft. 사료 조회·Bedrock·검증 지연 기록. PR120~122와 겹치는 답변 코드 조정 필요 |

이 작업들을 이번 배포에 함께 넣을지는 민준이 범위를 정한 뒤 별도 통합한다. 초안 상태나 모의 검사 통과를 실제 서비스 시험 완료로 처리하지 않는다.
