# Spec: local-dev (개발용 의존 서비스)

## 목표

풀스택·보안 팀원이 **AWS 계정 없이 명령 한 줄로** API·워커·DLQ 처리기가 기대는 외부 서비스를 Mac에서 띄우게 합니다. 클라우드가 꺼진 시간에도 개발·시험이 됩니다(개발 작업 가이드 5-5, 인프라 3.19, 명세서 F-OPS-06).

- 사용자: 풀스택(앱 개발·체인 시험), 보안(공격 시나리오 재현)
- 범위 밖: 앱 서비스 자체(API·워커·DLQ 처리기)의 Dockerfile과 compose 항목. 루트 `compose.yaml`(풀스택)이 이 파일을 `include`로 불러오고 앱 서비스만 더합니다. 이 폴더의 파일은 인프라만 고칩니다(12/4 풀스택 답변 9번, 명세 부록 B 232번). kind 클러스터는 `gitops` 모듈

## 구성

| 서비스 | 이미지 (정확한 태그는 구현 때 고정) | 포트 | 운영 환경의 대응 | 비고 |
|---|---|---|---|---|
| PostgreSQL | `pgvector/pgvector:0.8.7-pg17-bookworm` (12/7, 이전 `postgres:17-alpine`) | 5432 | RDS PostgreSQL + pgvector | 메이저 버전을 RDS와 같게. `init-db.sql`이 `vector` 확장과 `ml_job` 계정(로그인 없음)을 만듦(풀스택 12/6 요청 결정 1·3) |
| Valkey | `valkey/valkey:8-alpine` | 6379 | 클러스터 Redis(3.9) | 영속화 끔. 비밀번호 설정 |
| SQS 대체 | `softwaremill/elasticmq-native` | 9324 (UI 9325) | SQS 4개(3.8) | LocalStack은 2026-03부터 인증 토큰이 필요해 쓰지 않음 |
| S3 대체 | `adobe/s3mock` | 9090 | S3 `data` 버킷(3.10) | 시작할 때 버킷 생성 |
| Mailpit | `axllent/mailpit` | 1025(SMTP), 8025(UI) | SES(3.11) | |
| LiveKit 개발 모드 | `livekit/livekit-server --dev` | 7880, 7881, 7882/udp | LiveKit(3.20) | `P1` 기능이라 compose profile `live`로만 뜸 |

**SQS 큐 (인프라 3.8과 같은 이름·설정)**

| 큐 | 가시성 | 보존 | DLQ |
|---|---|---|---|
| `ai-care-emergency` | 30초 | 4일 | `ai-care-emergency-dlq`, 수신 3회 |
| `ai-care-emergency-dlq` | 300초 | 14일 | - |
| `ai-care-report` | 300초 | 4일 | `ai-care-report-dlq`, 수신 3회 |
| `ai-care-report-dlq` | 300초 | 14일 | - |

FCM(가짜 구현), Discord(콘솔), LLM(`LLM_PROVIDER=mock` 또는 Mac의 Ollama), 모의 119는 앱 코드 쪽이라 여기 없습니다.

## 명령

```bash
docker compose -f infra/local/compose.yaml up -d                 # 기본 서비스
docker compose -f infra/local/compose.yaml --profile live up -d  # LiveKit 포함
infra/local/verify.sh                                            # 동작 확인
docker compose -f infra/local/compose.yaml down -v               # 정리(데이터 삭제)
```

## 파일 구조

```
infra/local/
├── compose.yaml        # 서비스 정의
├── elasticmq.conf      # 큐 4개와 DLQ 연결
├── .env.example        # 앱이 쓸 접속 값(키 이름과 로컬 기본값, 실제 비밀값 없음)
├── verify.sh           # 동작 확인
└── README.md           # 사용법(한국어)
```

## 작성 규칙

- compose 서비스마다 `healthcheck`를 둡니다. `verify.sh`는 health가 모두 정상이 된 뒤 시작합니다.
- 비밀번호는 로컬 전용 기본값(`local-only-…` 형태)으로 `.env.example`에만 둡니다. 실제 값·AWS 키를 넣지 않습니다.
- 이미지 태그는 `latest`를 쓰지 않고 정확한 버전으로 고정합니다.
- 주석과 README는 한국어, 키 이름·명령은 영어.

## 검증 (`verify.sh`, 하나라도 실패하면 0이 아닌 값으로 끝남)

1. PostgreSQL: `pg_isready`, `SELECT 1`
2. Valkey: 비밀번호로 `PING` → `PONG`
3. SQS(aws cli, 더미 자격 증명, `--endpoint-url`):
   - 큐 4개가 있고, 긴급·보고서 큐의 redrive 대상과 `maxReceiveCount=3`이 맞다
   - **지연 메시지:** `DelaySeconds=2`로 보낸 메시지가 바로는 안 보이고 2초 뒤 보인다
   - **redrive:** 긴급 큐 메시지를 지우지 않고 가시성 0초로 3번 받은 뒤, 다음 받기 시도에서 원본 큐에서 사라지고 DLQ로 옮겨진다(`maxReceiveCount`를 넘는 시도에서 옮기는 SQS 방식과 같음, 12/1 ElasticMQ로 확인)
4. S3: `data` 버킷에 올리고 받은 내용이 같다
5. Mailpit: SMTP로 보낸 메일이 Mailpit API에 1통 보인다
6. (`live` profile이 떠 있을 때만) LiveKit 7880 응답

## 경계

- 항상: 이미지 태그 고정, healthcheck, 검증 스크립트 통과 후 PR
- 먼저 물어볼 것: 새 서비스 추가, 포트 변경(앱 기본값과 충돌), 운영과 다른 큐 설정
- 하지 않음: 실제 비밀값·AWS 키, LocalStack(인증 토큰 필요), 앱 서비스 Dockerfile 작성

## 완료 조건

- [x] 새로 클론한 상태에서 README 순서대로 `up -d` → `verify.sh`가 통과한다
- [x] 위 SQS 지연·redrive 확인이 실제로 동작한다
- [x] `down -v` 뒤 다시 `up -d`해도 통과한다(큐·버킷이 다시 만들어짐)

## 작업 나누기 (team-lead 규칙)

| # | 작업 | 등급 | 담당 |
|---|---|---|---|
| T1 | `compose.yaml`, `elasticmq.conf`, `.env.example` | L2 | 주니어 |
| T2 | `verify.sh` (SQS 지연·redrive 확인 포함) | L3 | 시니어 |
| T3 | `README.md` | L1 | 주니어 |
| T4 | 리뷰, 전체 검증, 채점 | L4 | 팀장 |

## 열린 질문

1. `.env.example`의 키 이름: 공통 규약은 앱 접두사(`API_DB_URL`, `WORKER_QUEUE_URL`)를 씁니다. 여기서는 인프라가 제공하는 값을 접두사 없는 이름(`DB_URL`, `SQS_ENDPOINT` 등)으로 한 번씩만 적고, 앱별 이름으로 옮기는 것은 풀스택이 정하게 둡니다.
