# 로컬 개발용 의존 서비스

API와 워커가 기대는 외부 서비스(PostgreSQL, Valkey, SQS, S3, 메일)를 AWS 계정 없이 Mac의 Docker로 띄웁니다. 설계 배경은 `infra/SPEC-local-dev.md`를 참고합니다.

## 1. 뜨는 서비스

| 서비스 | 이미지 | 포트 | 운영에서 대응하는 것 |
|---|---|---|---|
| postgres | `pgvector/pgvector:0.8.7-pg17-bookworm` | 5432 | RDS PostgreSQL (vector 확장, `ml_job` 계정은 `init-db.sql`) |
| valkey | `valkey/valkey:8.1.12-alpine` | 6379 | 클러스터 Redis |
| elasticmq | `softwaremill/elasticmq-native:1.7.1` | 9324(API), 9325(웹 UI) | SQS 큐 4개 |
| s3mock | `adobe/s3mock:5.2.3` | 9090 | S3 `data` 버킷 (로컬 이름 `ai-care-data`) |
| mailpit | `axllent/mailpit:v1.34.1` | 1025(SMTP), 8025(웹 UI) | SES |
| livekit (profile `live`) | `livekit/livekit-server:v1.13.11` | 7880, 7881, 7882/udp | LiveKit |

> **12/7 이미지 변경:** postgres를 pgvector 이미지로 바꿨습니다. 예전 볼륨에는 `init-db.sql`이 실행되지 않으므로 한 번 `docker compose -f infra/local/compose.yaml down -v` 뒤 다시 띄워 주세요(로컬 데이터가 지워집니다).

## 2. 준비물

- Docker Desktop: Compose v2가 포함되어 있어야 합니다.
- AWS CLI: `verify.sh`가 SQS와 S3를 확인할 때만 씁니다. 더미 자격 증명을 쓰므로 AWS 계정은 필요 없습니다.

```bash
docker compose version
aws --version
```

## 3. 시작, 확인, 정리

기본 서비스를 띄웁니다. `--wait`는 모든 healthcheck가 정상이 될 때까지 기다립니다.

```bash
docker compose -f infra/local/compose.yaml up -d --wait
```

LiveKit까지 함께 띄울 때는 profile을 붙입니다.

```bash
docker compose -f infra/local/compose.yaml --profile live up -d --wait
```

서비스가 운영과 같은 방식으로 동작하는지 확인합니다. DB, Valkey, SQS(큐 4개, DLQ 설정, 지연 메시지, DLQ 이동), S3, 메일, LiveKit(떠 있을 때만)을 확인하고, 하나라도 실패하면 0이 아닌 값으로 끝납니다. 시험용 메시지·파일·메일은 끝나면 지웁니다.

```bash
infra/local/verify.sh
```

컨테이너 상태를 보려면 다음 명령을 씁니다.

```bash
docker compose -f infra/local/compose.yaml ps
```

정리합니다. `down`은 컨테이너만 지우고, `down -v`는 DB 볼륨(`pgdata`)까지 지웁니다.

```bash
docker compose -f infra/local/compose.yaml down -v
```

## 4. 접속 값 `.env`

앱이 쓸 접속 값은 `.env.example`에 있습니다. 내 환경용으로 복사해 값을 바꿉니다.

```bash
cp infra/local/.env.example infra/local/.env
```

- `.env`가 없으면 `.env.example`의 값이 그대로 쓰입니다.
- `.env`는 `.gitignore`에 등록되어 있어 커밋되지 않습니다. 확인 명령은 다음과 같습니다.

```bash
git check-ignore -v infra/local/.env
```

- 비밀번호를 바꿀 때는 `DB_URL`, `REDIS_URL`처럼 비밀번호가 들어간 값도 함께 맞춥니다.
- 여기 값은 모두 로컬 전용입니다. 실제 비밀값이나 AWS 키는 넣지 않습니다. 운영 값은 Secrets Manager에서 주입합니다.
- 키 이름은 `POSTGRES_*`, `DB_URL`, `VALKEY_PASSWORD`, `REDIS_URL`, `SQS_*`, `S3_*`, `AWS_*`, `SMTP_*`, `MAILPIT_UI_URL`, `LIVEKIT_*`입니다. 앱별 이름으로 옮기는 일은 풀스택이 정합니다.

## 5. SQS 큐

큐 URL은 `http://localhost:9324/000000000000/<큐 이름>` 형식입니다. 설정은 `elasticmq.conf`에 있습니다.

| 큐 | 가시성 시간 | DLQ | 수신 한도 (maxReceiveCount) |
|---|---|---|---|
| `ai-care-emergency` | 30초 | `ai-care-emergency-dlq` | 3 |
| `ai-care-emergency-dlq` | 300초 | - | - |
| `ai-care-report` | 300초 | `ai-care-report-dlq` | 3 |
| `ai-care-report-dlq` | 300초 | - | - |

운영 보존 기간은 긴급 큐 4일, DLQ 14일, 보고서 큐 4일, 보고서 DLQ 14일입니다. ElasticMQ 설정에는 보존 기간 항목이 없어 넣지 않았습니다. 로컬에서는 메시지를 삭제하기 전까지 남습니다.

## 6. 운영과 다른 점

- SQS는 `elasticmq-native`로 대체합니다. 큐 이름, 가시성, DLQ 설정은 운영과 맞췄습니다. LocalStack은 인증 토큰이 필요해 쓰지 않습니다.
- S3는 `s3mock`으로 대체합니다. 경로 방식(path-style) 주소만 받으므로 `S3_FORCE_PATH_STYLE=true`로 둡니다.
- SES는 Mailpit의 SMTP로 대체합니다. 메일은 실제로 나가지 않으며 `http://localhost:8025`에서 봅니다.
- Valkey는 영속화를 껐습니다. 컨테이너를 지우면 데이터도 사라집니다.
- LiveKit는 `--dev` 모드입니다. 키는 `devkey`, `secret`으로 고정됩니다.
- FCM(가짜 구현), Discord(콘솔), LLM(`LLM_PROVIDER=mock`, Mac의 Ollama, 또는 OpenAI 호환 외부 LLM API(예: Gemini) — 값 형식은 `.env.example`의 LLM 절. 외부 API는 로컬·시연 PC 시험용이고 운영은 LiteLLM 별칭), 모의 119는 앱 코드 쪽 설정이라 여기 없습니다.
  - LLM 값(`LLM_API_KEY` 포함)은 `infra/local/.env`에 넣으면 `tools/demo/demo-up.sh`가 읽어 worker에 넘깁니다. dev worker는 `.env.example`만 읽으므로 `pnpm --filter @ai-care/worker dev`를 따로 띄울 때는 같은 값을 환경변수로 주어야 합니다. 키 값은 화면·로그에 찍히지 않습니다.

## 7. 자주 막히는 곳

- 포트 사용 중: 해당 포트를 쓰는 프로세스를 먼저 찾습니다. 포트를 바꾸면 앱 기본값과 충돌하므로 팀에 먼저 물어봅니다.

```bash
lsof -nP -iTCP:5432 -sTCP:LISTEN
```

- DB 비밀번호를 바꿨는데 접속이 안 됨: PostgreSQL은 처음 만들 때 비밀번호를 정합니다. 볼륨을 지워야 새 값이 반영됩니다.

```bash
docker compose -f infra/local/compose.yaml down -v
```

- healthcheck가 실패함: 서비스 로그를 봅니다. `postgres` 자리에 실패한 서비스 이름을 넣습니다.

```bash
docker compose -f infra/local/compose.yaml logs postgres
```

- `down -v` 뒤에는 DB가 빈 상태가 됩니다. 큐와 버킷도 컨테이너 안에 있으므로 다시 `up -d --wait`하면 새로 만들어집니다.
