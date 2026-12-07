# PTT · Haiku 5.5 별도 배포 (#136)

12/07 사용자 요청에 따라 기존 PTT 버튼 녹음·Azure STT/TTS는 유지하고 답변만 Haiku 5.5에 연결한다. 12/04의 main 원본 Ollama 배포 계획은 이 요청으로 대체됐다. 기존 PoC와 팀 테스트 컨테이너를 교체하지 않는다.

## 코드와 주소

통합 기준 `9b8928d`에는 기존 PTT 화면이 루트에 남아 있다. `/realtime-poc`의 실시간 음성과 달리 루트 `ChatExperience`는 `voiceModeEnabled=false`로 기존 `ChatVoiceButton`과 `ChatAnswerAudio`를 사용한다. 이를 `/ptt` basePath로 빌드해 `https://13.193.31.177/ptt`에서 실행한다. API·이미지의 appPath 처리, 경로별 쿠키와 대화 기록 키를 재사용한다.

`SEJONG_PTT_HAIKU=1`인 컨테이너만 기존 `requestBedrockCandidate`를 사용한다. Haiku 5.5 모델·도쿄 리전·토큰 상한·타임아웃·취소 처리와 기존 답변·출처 검사를 유지한다. 미설정 앱은 기존 Ollama 동작을 유지한다. 세션 요청 제한도 유지한다. Bedrock은 기존 PoC처럼 AWS 인증으로 직접 요청하며 무료 공급자로 장부에 등록하거나 비용이 0이라고 표시하지 않는다.

빌드 시 `NEXT_PUBLIC_SEJONG_PTT_HAIKU=1`을 넣어 추천 질문도 클라이언트 고정 답변을 사용하지 않고 Haiku API로 보낸다. 승인된 답변은 기존 Azure TTS API로 재생한다.

## 운영 설정

- 비밀 설정: `/opt/sejong-poc-ops/private/ptt.env`. Azure 키·지역, 기존 Bedrock 인증을 서버에서 주입한다. 비밀값은 이미지·Git·로그·채팅에 출력하지 않는다.
- `USAGE_PROVIDER_PLANS`에는 실제 확인된 Azure 무료 STT/TTS 항목만 둔다. 키 설정과 실제 사용 가능 여부는 구분한다.
- 원장: `/opt/sejong-poc-ops/private/ptt-usage`, UID/GID 1000 쓰기 권한. 기존 SQLite 원장과 분리한다.
- Compose 프로젝트 `sejong-ptt`, 외부 네트워크 `sejong-poc_default`, DNS 별칭 `sejong-ptt-web`. 호스트에 새 포트를 열지 않는다.
- gateway에서 `/ptt`와 `/ptt/*`만 `sejong-ptt-web:3000`으로 전달한다. 앱이 basePath를 처리하므로 경로를 제거하지 않는다. 기존 `/sejong-review`, `/ws`, `/realtime-poc`는 보존한다.

## 적용·복구

1. 현재 컨테이너 ID·이미지·시작 시각, 라우팅 원본과 SHA-256을 서버 내부 백업에 보존한다.
2. 공개 소스만 새 릴리스에 전달하고 실제 소스 커밋을 SOURCE_REVISION 빌드 인자로 전달해 Dockerfile로 빌드한다.
3. 비밀 설정·원장 권한을 준비한다. `PTT_IMAGE=<태그> docker compose -p sejong-ptt -f <릴리스>/ops/ptt/compose.yaml config --quiet`로 정적 파싱을 확인한다. 전체 설정은 출력하지 않는다.
4. 같은 변수·파일로 `up -d --no-build --pull never`를 실행한다. 라우팅은 백업 후 PTT handle만 추가하고 `caddy validate` 후 reload한다. 기존 컨테이너는 재시작하지 않는다.
5. HTTPS 화면·이미지·API와 실제 이미지/커밋을 확인한다. 사람의 마이크·스피커 시험은 사용자가 수행한다.
6. 실패하면 백업 라우팅을 복원·검증·reload하고 `sejong-ptt`만 stop한다. 기존 컨테이너·이미지·원장·인증서는 삭제하지 않는다.

## 확인 상태

구현·배포 진행 중이다. 실제 배포 주소·이미지 ID, 정적 검사·CPU 컴파일·서버 조회와 사람의 음성 시험을 구분해 기록한다. 게임 실행 및 CUDA/GPU 검증은 수행하지 않는다.

## 이전 PTT 환경

[#56](https://github.com/knu-history-ai/sejong-talk/issues/56#issuecomment-6149689394), [#65](https://github.com/knu-history-ai/sejong-talk/issues/65#issuecomment-6661116200)의 실제 PTT는 유진 PC의 Ollama/Qwen과 Azure 음성이었고 모바일은 Cloudflare 임시 터널을 사용했다. 현재 Lightsail에서 Ollama 설정이 없다는 것을 과거 PTT가 동작하지 않았다는 뜻으로 해석하지 않는다. 이번에는 사용자가 Haiku 5.5를 명시적으로 요청했으므로 Ollama 호스트 준비는 필요하지 않다.
