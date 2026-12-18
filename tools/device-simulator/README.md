# 이벤트 시뮬레이터 (`@ai-care/device-simulator`)

감지 앱 없이 기기 이벤트와 사건 모드 좌표를 서버로 보내는 명령줄 도구입니다. 데모와 통합 시험에서 낙상 한 번을 끝까지 흘려 보낼 때 씁니다. (이슈 #92, 명세 02 F-OPS-08)

## 빠른 실행

사전 준비: 로컬 DB에 시드가 들어가 있고 API가 떠 있어야 합니다. 시드에는 시뮬레이터 전용 기기(`데모 모드 허용` 켜짐)가 들어 있습니다. 서버는 이 기기에서 온 사건에 시험 표식(`is_test`)을 붙이므로 시뮬레이터 본문에는 시험 값을 넣지 않습니다.

```bash
pnpm --filter @ai-care/device-simulator simulate fall                       # 누움 유지 각본
pnpm --filter @ai-care/device-simulator simulate fall --scenario recover    # 회복 각본
pnpm --filter @ai-care/device-simulator simulate fall --scenario cut         # 끊김 각본
pnpm --filter @ai-care/device-simulator simulate long-lying --rule FLOOR     # 장시간 누움 (서버는 #174 전까지 503)
pnpm --filter @ai-care/device-simulator simulate heartbeat --count 3 --interval 5
pnpm --filter @ai-care/device-simulator simulate heartbeat --status low-battery   # 배터리 경고 (high-temp는 온도 경고)
pnpm --filter @ai-care/device-simulator simulate heartbeat --status cut           # 한 번 보내고 멈춤: 180초 뒤 끊김
pnpm --filter @ai-care/device-simulator simulate activity --hours 24              # 활동 요약 하루치
pnpm --filter @ai-care/device-simulator simulate help-request                # 도움 요청: 취소하지 않음 → 5초 뒤 119(모의)
pnpm --filter @ai-care/device-simulator simulate help-request --scenario cancel  # 도움 요청: 5초 안에 취소
pnpm --filter @ai-care/device-simulator simulate scenarios
```

## 각본

| 이름 | 흐름 | 끝나는 조건 |
|---|---|---|
| `lying` (기본) | 낙상 이벤트 → 사건 모드 좌표(누운 자세) → 재확인 요청 때도 누운 채로 좌표 전송 | 서버가 `INCIDENT_MODE_STOP` 보냄, 또는 사건이 끝남(모의 119·조치·회복, 이유 `INCIDENT_ENDED`), 또는 `--max-seconds` |
| `recover` | 낙상 이벤트 → 누운 좌표 → 재확인 요청이 오면 2초에 걸쳐 일어나 선 자세 좌표 전송 | 서버가 `INCIDENT_MODE_STOP` 보냄, 또는 사건이 끝남(회복·조치, 이유 `INCIDENT_ENDED`), 또는 `--max-seconds` |
| `cut` | 낙상 이벤트 → 누운 좌표 → 재확인 요청이 오면 실시간 연결을 끊고 좌표를 더 보내지 않음(판정 불가) | 사건이 끝남(이유 `INCIDENT_ENDED`), 또는 `--max-seconds` |

도움 요청 각본(`help-request`, #170). 도움 요청은 기기 이벤트가 아니라 대상자 폰이 `POST /help-requests`로 보냅니다(02 F-OPS-08 표, 06장 3-1). 그래서 기기 토큰이 아니라 시드의 시뮬레이터 대상자 폰(`SIMULATOR_PHONE_ID`, 시드 `SEED_IDS.recipientPhones.simulator`) 토큰을 씁니다. 토큰은 `--token`, 환경변수 `RECIPIENT_PHONE_TOKEN`, 로컬 서명(접속 주소가 이 컴퓨터일 때 `AUTH_JWT_SECRET`) 순서로 정합니다. `--phone-id`로 다른 폰을 고를 수 있습니다.

| 이름 | 흐름 | 끝나는 조건 |
|---|---|---|
| `call` (기본) | 도움 요청 → 취소하지 않고 기다림 → `GET /recipient-devices/me`로 119 접수 결과를 1초마다 봄 | 접수 결과 `ACCEPTED`·`FAILED`, 또는 취소 마감 뒤 30초(`HELP_CALL_WATCH_SEC`) |
| `cancel` | 도움 요청 → 1초(`HELP_CANCEL_AFTER_SEC`) 뒤 취소(`POST /help-requests/{incidentId}/cancellation`) | 취소 응답 |

진행 중인 사건이 있으면 서버가 새 사건 없이 그 사건에 도움 요청을 기록하고 바로 119로 넘깁니다(결과 `MERGED`, 취소할 수 없음). 1시간 상한을 넘으면 429 `HELP_REQUEST_LIMITED`(결과 `REJECTED`)입니다.

공통 동작:

1. 가능하면 먼저 heartbeat를 한 번 보냅니다. 서버가 받지 않으면(아직 처리 안 함, 503) 경고만 남기고 계속합니다.
2. `낙상 감지` 이벤트를 `POST /api/v1/devices/{deviceId}/events`로 보냅니다. 응답의 사건 ID로 사건 모드를 시작합니다.
3. WebSocket(`/api/v1/realtime`)은 가장 먼저 `AUTH`를 보냅니다. 사건 모드 동안 `--fps`(기본 5)로 좌표 프레임을 보냅니다.
4. `RECHECK_REQUEST`가 오면 그 `recheckRequestId`를 프레임에 담고, 카메라별 `seq`를 1부터 다시 셉니다.
5. 사건 모드 동안 2초마다 `GET /api/v1/devices/{deviceId}/state`를 묻습니다. 서버가 사건 모드가 아니라고(또는 다른 사건이라고) 답하면 "서버가 사건 모드를 끝냈다고 답해 … 멈춥니다"를 남기고 끝냅니다(이유 `INCIDENT_ENDED`). 서버가 아직 `INCIDENT_MODE_STOP`을 보내지 않아서(보내는 쪽은 #134) 두는 동작입니다. 묻지 못하면(연결 실패, 서버 오류, 1.5초 안에 답이 없음) 좌표를 계속 보내며 경고를 한 번 남기고, 다음 주기에 다시 묻습니다. 계속 실패하면 `--max-seconds`에 멈춥니다. 조회 간격 2초는 시연용입니다(명세 06장의 감지 앱은 30초).
6. `--no-realtime`이면 이벤트만 보내고 끝냅니다.

## 기기 토큰을 얻는 방법

토큰 값은 저장하지도 출력하지도 않습니다. 시드는 `devices.token_id`만 저장합니다. 우선순위:

1. `--token <값>` (쉘 기록에 남으므로 권장하지 않음)
2. 환경변수 `DEVICE_TOKEN`
3. 위 둘이 없고 API 주소가 이 컴퓨터(`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`)이면 `AUTH_JWT_SECRET`으로 시드 기기의 토큰을 직접 만듭니다. `AUTH_JWT_SECRET`은 환경변수 → `infra/local/.env` → `infra/local/.env.example` 순으로 읽습니다.

다른 호스트를 가리키면서 토큰이 없으면 직접 만들지 않고 멈춥니다. 운영 서버로 가짜 토큰을 만들어 보내는 일을 막기 위해서입니다.

운영에서는 기기 토큰을 발급하는 경로가 없어(#96) 이 도구로 낙상을 보낼 수 없습니다. 운영에서 긴급 체인을 시험할 때는 관리자 웹 `AD-060` 사건 모니터의 "모의 낙상"(명세 F-ADM-05, #415)을 씁니다. 서버가 이 도구의 `lying` 낙상 이벤트와 같은 값(`buildFallEvent`)을 서버 안에서 만들어 넣습니다(`backend/api/src/mock-falls/mock-fall-event.ts`, 같은 값인지는 `mock-fall-event.test.ts`가 확인). 시드의 시뮬레이터 기기는 `is_simulator`가 켜져 있어 모의 낙상의 대상입니다.

## 옵션

| 옵션 | 뜻 |
|---|---|
| `--api-url <주소>` | API 주소. 기본 `http://localhost:${API_PORT:-3000}` |
| `--device-id <ID>` | 기기 ID. 기본은 시드의 시뮬레이터 기기 |
| `--token-id <값>` | 로컬 토큰의 `jti`. 기본은 시드의 시뮬레이터 기기 토큰 ID |
| `--fps <수>` | 사건 모드 좌표 빈도. 기본 5 |
| `--max-seconds <초>` | 사건이 끝나지 않을 때 멈출 시간. 기본 300 |
| `--no-realtime` | WebSocket 없이 이벤트만 보냄 |
| `--config-version <값>` | 이벤트의 설정 버전 |
| `--count`, `--interval` | `heartbeat` 전용. 횟수(0은 Ctrl+C까지), 간격(초) |
| `--status <값>` | `heartbeat` 전용. `normal`(기본), `low-battery`, `high-temp`, `cut`(`--count`번 보내고 멈춤) |
| `--rule <값>` | `long-lying` 전용. 누움 기준. 기본 `FLOOR` |
| `--all-seed-devices` | `heartbeat` 전용. 시드 기기 3대(안방·거실·시뮬레이터)에 각자의 로컬 토큰으로 보냄. `--token`·`--device-id`·`--token-id`와 같이 쓸 수 없고, 접속 주소가 이 컴퓨터일 때만 씀(#297) |

Ctrl+C를 누르면 진행 중인 각본을 멈추고 연결을 닫습니다.

## 데모 순서 (로컬)

```bash
pnpm local:up                         # 로컬 DB·큐 (이미 떠 있으면 생략)
pnpm db:migrate
pnpm db:seed                          # 시드 비밀번호 환경변수는 backend/api/src/seed/README.md 참고
pnpm --filter @ai-care/api dev        # 다른 터미널
pnpm --filter @ai-care/worker dev     # 다른 터미널: 2차 알림·재확인·119 모의를 진행
pnpm --filter @ai-care/device-simulator simulate fall --scenario lying
```

시연 중에는 시드 기기 3대가 모두 heartbeat를 보내야 홈의 대상자가 "정상"으로 보입니다(기기 하나라도 `device.offline_threshold_sec`(180초) 넘게 신호가 없으면 "주의"). 다른 터미널에서 계속 돌려 둡니다(#297).

```bash
pnpm --filter @ai-care/device-simulator simulate heartbeat --all-seed-devices --count 0
```

`--scenario recover`로 바꾸면 재확인 요청 뒤 일어나 사건이 정리되는 흐름을 볼 수 있습니다. 재확인과 119 모의 단계는 워커가 시간 규칙에 따라 진행하므로, 워커 없이 API만 띄우면 1차 알림 단계에서 멈춥니다.

## 서버와 맞는지 확인

- 시뮬레이터 안: 가짜 HTTP·WebSocket 서버로 각본 전체를 시험합니다(`pnpm --filter @ai-care/device-simulator test`).
- 서버 쪽: `backend/api/src/seed/simulator-compat.test.ts`가 시뮬레이터가 만든 낙상 이벤트가 서버의 최종 확인(점수 재계산·좌표 정합성·제때 도착)을 통과하는지, 토큰이 서버 확인기를 통과하는지, 기본 ID가 시드와 같은지 확인합니다.

## 아직 없는 것

- `long-lying`은 서버가 `LYING_DETECTED`를 처리하기 전(#174)까지 503 `SERVICE_NOT_READY`를 받습니다.
- 활동 요약 7일치는 보낼 수 없습니다. 서버는 24시간이 지난 묶음을 받지 않습니다(명세 03 F-DET-06 4번).
