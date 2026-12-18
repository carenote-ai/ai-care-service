# 긴급 체인·활동 요약 통합 시험 (`@ai-care/chain-it`)

시뮬레이터(`tools/device-simulator`) 각본을 로컬에 띄운 실제 api·worker에 보내, 긴급 체인과 활동 요약 → 하루 집계 → 일일 리포트가 처음부터 끝까지 이어지는지 명령 하나로 확인합니다. (이슈 #110·#117, 명세 02 F-OPS-06·08)

```bash
pnpm test:chain                      # 전체 각본 (약 2분, 처음에는 빌드 때문에 더 걸림)
pnpm test:chain --only lying,recover # 고른 각본만
pnpm test:chain --only activity-hour,activity-day # 활동 요약만 (몇 초)
pnpm test:chain --skip-build         # 방금 빌드했으면 공통 패키지 빌드를 건너뜀
```

사전 준비: Docker Desktop이 켜져 있고 `pnpm install`을 마친 상태. `infra/local/.env`는 없어도 됩니다.

## 각본

| 이름 | 보내는 것 | 통과 조건 |
|---|---|---|
| `docs` | `GET /api/docs/json` | 묶음 1~3 `P0` API(`src/expected-paths.ts`)가 Swagger에 모두 있음. 빠진 경로를 출력하고, 아직 병합되지 않은 이슈의 경로는 "병합 대기"로 따로 출력 |
| `offline` | heartbeat 한 번 뒤 멈춤(`simulate heartbeat --status cut --count 1`) | 기기가 끊김이 되고(`offline_since`, 단계 `OFFLINE`), 1차 담당자에게 `DEVICE_OFFLINE` 알림이 한 번만 가고 다른 사람에게는 가지 않음 |
| `help-cancel` | 도움 요청 뒤 1초에 취소(`simulate help-request --scenario cancel`, 시드의 시뮬레이터 대상자 폰 토큰) | 사건 `DISMISSED`·`SELF_CONFIRM`, 취소 유예가 지난 뒤에도 119(모의) 접수 행 없음 (#170) |
| `help-call` | 도움 요청 뒤 취소하지 않음(`simulate help-request --scenario call`) | 사건 `ESCALATED_119`, 119(모의) 접수 행(사유 `HELP_REQUEST`)이 접수 완료 (#170) |
| `lying` | 낙상 → 계속 누움(`simulate fall --scenario lying`) | 1차 → 2차 → 재확인(위험 지속) → 사건 `ESCALATED_119`, 119(모의) 접수 행(`NO_RESPONSE`), 시험 표시(`is_test`), 사건의 추적 ID(`incidents.trace_id`)가 `api.log`·`worker.log`에 같은 값으로 남음(#168) |
| `shadow` | 낙상 → 계속 누움을 두 번. 두 번째 사건은 감지 직후 `shadow_predictions` 행을 넣음(#203) | 두 사건 모두 `ESCALATED_119`까지 가고, 사건 이력 순서와 알림 건수가 같으며 감지 시각에서 잰 시각 차이(1차 알림 포함)가 3초 안 |
| `recover` | 낙상 → 재확인 때 일어남(`simulate fall --scenario recover`) | 사건 `RECOVERY_PENDING`, 119(모의) 접수 행 없음, 시험 표시 |
| `activity-hour` | 활동 요약 1시간분(`simulate activity --hours 1`, 시드 안방·거실) | 1차 담당자로 로그인해 `GET /recipients/{recipientId}/activity`로 본 그날 자세별 시간이 1시간 모양(서 있음 5분, 앉음 25분, 누움 20분, 화면에 없음 10분)만큼 늘어남 |
| `activity-day` | 활동 요약 24시간분(`simulate activity --hours 24`) 뒤 보고서 큐에 오늘(한국 시간) `REPORT_GENERATE`를 바로 넣음 | 오늘 집계와 일일 리포트(`reports.content.activity.postureMinutes`)가 각본(오늘에 든 시간 × 1시간 모양)과 같고 리포트가 `PENDING_REVIEW`. 어긋나면 집계와 리포트 중 어디서 어긋났는지 출력 |

각본은 위 순서로 돕니다. 도움 요청은 진행 중인 사건(`ESCALATED_119` 포함)이 있으면 그 사건에 합쳐지므로 낙상 각본 앞에 둡니다. 활동 요약 각본은 체인 각본과 서로 영향을 주지 않아 맨 뒤에 둡니다. 끊김 알림은 진행 중인 체인 사건(회복 확인 대기 포함)이 있는 대상자에게 미뤄지고, 새 낙상은 1·2차 알림 중인 사건에 병합되기 때문입니다.

실패하면 그 사건의 현재 상태와 사건 이력(`incident_events`)을 감지 시각 기준 경과 초로 보여 줍니다. 어느 단계에서 멈췄는지 여기서 봅니다.

```text
사건 …: 상태 NOTIFYING_2ND, 단계 2, 타이머 READ (+10.0초), 재확인 결과 -, 시험 표시 있음
      +0.0초  MODE_STARTED
      +5.1초  STEP_CHANGED  reason=READ_TIMEOUT fromStep=1 toStep=2
```

## 무엇을 띄우나

사람이 쓰는 로컬 구성과 섞이지 않게 같은 컨테이너를 쓰되 이름과 포트만 바꿉니다. `pnpm local:up`이나 `tools/demo/demo-up.sh`가 떠 있어도 됩니다.

이미 있는 컨테이너는 다시 만들지 않고 켜기만 합니다(`--no-recreate`). 컨테이너가 아직 없으면 이 명령을 돌린 폴더 기준으로 만들어지므로, 작업 폴더(worktree)에서 처음 돌렸다면 그 폴더를 지우기 전에 기본 폴더에서 `pnpm local:up`(또는 `node tools/local-compose.mjs up -d postgres valkey elasticmq`)으로 다시 띄웁니다.

| 항목 | 시험 | 평소 로컬 |
|---|---|---|
| DB | `ai_care_chain_it` (실행마다 지우고 새로 만들어 마이그레이션·시드) | `ai_care` |
| 큐 | `ai-care-chain-it-emergency` 등 4개 (실행마다 비움) | `ai-care-emergency` 등 |
| api·worker 포트 | 3100·3101 | 3000·3001 |
| 설정 | `config/detection.yaml` 사본(아래 값만 바꿈) | 저장소 파일 |
| 119·푸시·LLM | 가짜 구현(콘솔 로그). `infra/local/.env`의 웹훅·FCM 키는 쓰지 않음 | `.env` 값 |

설정 사본에서 바꾸는 값(`src/config.ts`): 프로필 `demo`, 1·2차 확인 대기 5초, 조치 대기 15초, 재확인 10초, 푸시 유효시간 15초, 끊김 기준 10초, heartbeat 주기 2초(워커의 끊김 점검 주기). 체인 규칙과 상한은 그대로 둡니다. 저장소 설정에서 키 이름이 바뀌면 사본을 만들지 않고 멈춥니다.

로그는 운영체제 임시 폴더의 `carenote-chain-it/`(`setup.log`, `api.log`, `worker.log`, `simulator-*.log`)에 남습니다. 시험 DB도 다음 실행 전까지 남아 있어 직접 들여다볼 수 있습니다.

`activity-day`는 어제가 아니라 오늘 리포트를 만듭니다. 워커가 켜질 때 정해진 시각 작업(#153)이 어제까지의 판 1 작업을 자료 없이 이미 처리해, 같은 중복 방지 키로는 다시 만들지 않기 때문입니다. 그래서 한국 시간 0시대(오늘 끝난 1시간이 없음)에는 실패로 알리니 1시가 지난 뒤 돌립니다. 1시간 모양은 시뮬레이터의 `ACTIVITY_PROFILES`(`tools/device-simulator/src/activity.ts`)를 합친 값이라, 모양을 바꾸면 `src/activity.ts`의 `SEED_HOUR_MINUTES`도 고칩니다.

## 각본 더하기

체인 각본은 `src/scenarios.ts`의 `SCENARIOS`, 활동 요약 각본은 `src/activity.ts`의 `ACTIVITY_SCENARIOS`에 항목 하나(`name`, `title`, `run(ctx)`)를 더합니다. `ctx`에는 시험 DB 연결, api 주소, 시뮬레이터를 돌리는 `runSimulator`, 시드의 시뮬레이터 기기·대상자·1·2차 담당자가 있습니다. 준비, 시계 당기기, 실패 출력은 그대로 씁니다.

뒤 묶음의 API 이슈가 경로를 더하면 `src/expected-paths.ts`에 한 줄을 더하고 `pnpm test:chain --only docs`로 확인합니다.

## CI

`pnpm test`(CI)는 이 패키지의 단위 시험(설정 사본, Swagger 비교, 이력 출력, 활동 요약 기대값)만 돌립니다. 통합 시험은 Docker가 필요해 CI에서 돌리지 않습니다.
