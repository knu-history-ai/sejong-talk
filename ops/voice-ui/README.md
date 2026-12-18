# #149 음성 대화 UI 별도 시험 배포

#149의 버튼 통합·대화 상태 표시를 팀 테스트(`/sejong-review`)를 바꾸지 않고 따로 시험하기 위한 배포 자료다. 기능 PR은 `feat/149-voice-ui-unified-button` → `dev`이고, 이 브랜치(`deploy/149-voice-ui-preview`)는 시험 배포 전용이라 병합하지 않는다.

## 코드와 주소

- 기준: 팀 테스트 배포본 `codex/demo-integration`(`9bf2a79`) 위에 #149 커밋을 cherry-pick했다. 시안이 이 통합판 화면(글로 질문, 음성 지연 측정 포함)을 기준으로 만들어졌기 때문이다.
- 충돌은 `VoiceQuestionMode` 한 곳이었다. 기존 상태 카드·시작/종료 버튼을 없애고 오류 안내와 `VoiceTimingPanel`(음성 지연 측정)만 남겼다. 지연 측정은 `/sejong-review`와 `/voice-ui`에서만 보인다.
- 예정 주소: `https://13.193.31.177/voice-ui/realtime-poc?bargein=off`
- 바뀌는 것은 웹 화면뿐이다. 음성 서버 코드는 팀 테스트와 같으므로 기존 팀 테스트 voice(`sejong-team-voice`)와 ElevenLabs 엔진을 그대로 쓴다. 새 voice 컨테이너나 엔진 설정 변경은 필요 없다.
- `/voice-ui`에서도 브라우저 계측, 세션을 확인하는 지연 조회 API, 내부 음성 WebSocket 연결을 사용할 수 있다. 글 답변을 Bedrock으로 연결하려면 기존 팀 테스트와 같은 `TEAM_TEXT_ANSWER_PROVIDER` 및 사용량 한도 설정을 주입한다.

## 운영 설정

- 비밀 설정: `/opt/sejong-poc-ops/private/voice-ui.env`. 팀 테스트 web 컨테이너가 쓰는 설정(ElevenLabs 키·엔진 ID, Bedrock 인증, Azure, `TEAM_VOICE_TIMING`, `TEAM_VOICE_INTERNAL_ORIGIN` 등)을 같은 이름으로 복사한다. 값은 출력하지 않고 이름과 설정 유무만 대조한다. 권한 600.
- 사용량 원장: `/opt/sejong-poc-ops/private/voice-ui-usage`, UID/GID 1000, 권한 700. 팀 테스트 원장과 분리한다.
- Compose 프로젝트 `sejong-voice-ui`, 외부 네트워크 `sejong-poc_default`, 별칭 `sejong-voice-ui-web`. 호스트 포트를 새로 열지 않는다. 팀 테스트 voice가 이 네트워크에서 `TEAM_VOICE_INTERNAL_ORIGIN`으로 닿는지 배포 전에 확인한다(다르면 해당 네트워크를 추가한다).
- gateway에는 `/voice-ui`, `/voice-ui/*` → `sejong-voice-ui-web:3000` handle만 추가한다. 앱이 basePath를 처리하므로 경로를 제거하지 않는다. 기존 `/sejong-review`, `/ptt`, `/ws`, `/realtime-poc`는 건드리지 않는다.

## 적용 (PTT #136과 같은 절차)

1. 현재 컨테이너 ID·이미지·시작 시각·재시작 횟수, 라우팅 원본과 SHA-256을 `/opt/sejong-poc-backups/pre-voice-ui-<날짜>`에 보존한다.
2. 이 브랜치의 공개 소스를 새 릴리스 경로(`/opt/sejong-voice-poc/releases/voice-ui-<커밋>`)에 받고 빌드한다.

   ```sh
   sudo docker build --target web -f ops/voice-ui/Dockerfile \
     --build-arg SOURCE_REVISION="$(git rev-parse HEAD)" \
     -t "sejong-voice-ui-web:$(git rev-parse --short HEAD)" .
   ```

3. 비밀 설정·원장 권한을 준비하고 정적 파싱을 확인한다. 전체 설정은 출력하지 않는다.

   ```sh
   sudo env VOICE_UI_IMAGE=sejong-voice-ui-web:<커밋> docker compose -p sejong-voice-ui -f ops/voice-ui/compose.yaml config --quiet
   ```

4. 같은 변수·파일로 `up -d --no-build --pull never`를 실행한다. 라우팅은 백업 후 `/voice-ui` handle만 추가하고 `caddy validate` 후 reload한다. 기존 컨테이너는 재시작하지 않는다.
5. `/voice-ui/realtime-poc` HTTPS 200, `/voice-ui/images/voice-ui/voice-controls.svg` 200, 기존 `/sejong-review/realtime-poc` 200, 기존 컨테이너 식별자 전후 일치를 확인한다.
6. 사람이 PC·휴대폰 실마이크로 시작 → 질문 → 답변 → 종료 → 재시작, 연속 클릭, 권한 거부 후 재시도, 종료 후 마이크 표시 꺼짐을 확인한다.

## 되돌리기

백업한 라우팅을 복원·`caddy validate`·reload한 뒤 `sejong-voice-ui` 프로젝트만 stop한다. 기존 컨테이너·이미지·원장·인증서는 삭제하지 않는다.

```sh
sudo env VOICE_UI_IMAGE=sejong-voice-ui-web:<커밋> docker compose -p sejong-voice-ui -f <릴리스>/ops/voice-ui/compose.yaml stop
```

## 확인 상태

- 로컬(Windows, Chrome): 이 브랜치를 `/voice-ui` basePath로 실행해 예시 대화(모의 음성)로 시작 전 → 마이크 확인 중 → 연결 중 → 말씀해 주세요 → 답변 준비 중 → 세종대왕이 답하고 있어요 → 종료 → 재시작 → 글로 질문 전환을 PC(1440px)·휴대폰(390px) 폭에서 확인했다.
- 권한 거부·토큰 발급 실패 시 오류 안내와 재시도 가능, 빠른 연속 클릭 시 토큰 요청 1회, 지연 측정 패널 표시를 확인했다.
- 타입 검사 통과, 단위 테스트 456개 중 455개 통과. 실패 1건(`nongsajikseol-answers`)은 Windows에서 SQLite 파일 잠금(EBUSY)으로 생기며, 수정 전 `codex/demo-integration`에서도 같게 실패한다.
- 2026-12-18 Lightsail에 [별도 시험 주소](https://13.193.31.177/voice-ui/realtime-poc?bargein=off)를 배포했다. 웹 소스 `565591068fd81dcfd3ea5f04cccf386fa91d6cba`, 웹 이미지 `sha256:821930232eaf18998c8faba72371ece02226922d00f3bb6c8023c87b6f9f3309`, 공용 팀 테스트 음성 서버 이미지 `sejong-team-voice:656bfa85253e`를 사용한다.
- 외부 HTTPS에서 별도 페이지·스프라이트·기존 팀 테스트·발표판·PTT가 모두 200을 반환했다. 스프라이트의 상태 아이콘 6종과 `/voice-ui/_next/` 경로를 확인했다. 음성 서버 내부 상태 요청이 성공했고, 기존 컨테이너 8개의 ID·이미지·시작 시각·재시작 횟수는 전후 일치했다.
- 복구용 라우팅 원본과 컨테이너 비교는 서버의 `/opt/sejong-poc-backups/pre-voice-ui-20261218-5655910`에 보관했다. 새 릴리스는 `/opt/sejong-voice-poc/releases/voice-ui-5655910`이다.
- 실제 마이크·음성 재생 및 ElevenLabs·Bedrock 호출, 게임 실행, CUDA/GPU 검증은 하지 않았다.
