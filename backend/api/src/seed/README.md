# 테스트 계정과 시드 데이터 (#89)

명세 02 F-AUTH-08의 계정과 가상 데이터를 넣습니다. 모든 이름·번호·주소는 가상이고(명세 1장 S5) 비밀번호·이메일 값은 저장소에 없습니다.

## 실행 순서

```bash
pnpm local:up            # PostgreSQL 등 의존 서비스
cp infra/local/.env.example infra/local/.env   # 그리고 .env의 SEED_* 값을 채웁니다
pnpm db:migrate          # 표 만들기
pnpm db:seed             # 시드 넣기. 두 번 실행해도 중복되지 않습니다
pnpm --filter @ai-care/api dev   # API 서버
```

- `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_CARE_WORKER_PASSWORD`, `SEED_SOCIAL_WORKER_PASSWORD`, `SEED_GUARDIAN_PASSWORD`, `FIELD_ENCRYPTION_LOCAL_KEY` 가운데 하나라도 비어 있으면 아무것도 넣지 않고 빠진 키 이름만 알립니다(종료 코드 0). 값은 로그에 쓰지 않습니다.
- `.env`는 Git에 올라가지 않습니다. `infra/local/.env`가 `.env.example`보다 앞섭니다(이미 설정된 환경변수가 가장 앞).
- 비밀번호를 잊었을 때: `.env`의 값을 바꿔 `pnpm db:seed`를 다시 실행하면 그 계정의 비밀번호가 바뀌고 잠금과 갱신 토큰이 풀립니다(F-AUTH-09).
- 운영(`NODE_ENV=production`)에서는 실행되지 않습니다.

## 넣는 데이터

| 구분 | 내용 |
|---|---|
| 계정 | 관리자 `TEST-A01`(`ADMIN`, 이메일은 `SEED_ADMIN_EMAIL`), 1차 담당자 `TEST-S01`(`CARE_WORKER`), 2차 담당자 `TEST-W01`(`SOCIAL_WORKER`), 보호자 `TEST-G01`(`GUARDIAN`). 로그인 ID는 앱 mock 계정과 같습니다 |
| 기관 | `시범 기관` 1곳 |
| 가상 대상자 | `TEST-S01`(가상대상자01), 로그인 없음. 1차 `TEST-S01` 계정, 2차 `TEST-W01` 계정, 보호자 `TEST-G01` 연결 |
| 기기 | 안방(`BEDROOM`), 거실(`LIVING_ROOM`) 2대와 이벤트 시뮬레이터 전용 1대(`OTHER`, 라벨 `시뮬레이터`, "데모 모드 허용"이 켜짐). 토큰은 저장하지 않습니다 |
| 안부확인 | `eval/expected`의 N01(방문 12/01), N02(전화, 날짜는 12/02로) |
| 사건 | 이미 끝난 사건 둘: `FALL-20261203-0001`(`RESOLVED`, 방문, 안방 카메라), `FALL-20261205-0001`(`DISMISSED`, 오탐, 거실 카메라). 감지한 카메라(`incident_devices`)가 하나씩 붙어 사건 목록·기록에 카메라 이름이 보입니다(#280). 진행 중 사건은 넣지 않습니다 |
| 보고서 | 일일(12/01)·사건 보고서 각 1건, `PENDING_REVIEW` |

고정 ID와 로그인 ID는 `ids.ts`(`SEED_IDS`, `SEED_LOGIN_IDS`)에 있고, 사용자·대상자 ID는 앱 mock(`apps/care-app/src/mocks/fixtures.ts`)과 같습니다.

## 이후 이슈가 알아야 할 것

- **기기 토큰**: 시드는 `devices.token_id`만 넣습니다. 토큰은 `signDeviceToken({ deviceId, tokenId }, AUTH_JWT_SECRET)`(`backend/api/src/devices/device-token.ts`)로 만듭니다. `deviceId`는 `SEED_IDS.devices.*`, `tokenId`는 `SEED_DEVICE_TOKEN_IDS.*`입니다. 시뮬레이터 전용 기기(`SEED_IDS.devices.simulator`, `is_demo_mode_allowed` 켜짐)는 #92가 더했고, `tools/device-simulator`가 로컬 주소에서 이 토큰을 직접 만들어 씁니다(`tools/device-simulator/README.md`).
- **이미 있는 행은 고치지 않습니다**: 사건·알림·보고서·감사 로그는 지울 수 없는 표라서 시드는 지우고 다시 넣지 않고, 고정 ID가 있으면 건너뜁니다.
- **지난 사건의 카메라(#280)**: `incident_devices`에는 유일 제약이 없어서 고정 ID(`SEED_IDS.incidentDevices`)로 중복을 막습니다. 카메라가 없던 때 시드한 DB에 다시 `pnpm db:seed`를 실행하면 이 두 행만 더해지고 다른 행은 건드리지 않습니다.
- 시드 사건의 표시 번호는 12/03·12/05 날짜입니다. 시뮬레이터가 만드는 사건과 겹치지 않습니다.

## 같은 로컬 DB를 여러 사람·세션이 함께 쓸 때 (#280)

`pnpm db:seed`는 이미 있는 행을 건너뛰지만, **계정 비밀번호만은 예외**입니다. 환경변수의 `SEED_*` 값이 DB에 있는 비밀번호와 다르면 그 계정의 비밀번호를 바꾸고 잠금과 갱신 토큰도 풀어 로그인 중인 세션을 끊습니다(F-AUTH-09). 같은 DB(`ai_care`)를 쓰는 사람·세션이 서로 다른 값으로 시드를 돌리면 서로의 로그인이 깨집니다. 두 가지 중 하나를 씁니다.

1. **`SEED_*` 값을 모두 같게 둡니다.** 같은 DB를 쓰는 사람끼리 값을 정해(저장소·이슈·PR·채팅에는 쓰지 않고 따로 전달) 각자의 `infra/local/.env`에 같은 값을 넣습니다. 한 사람이라도 다른 값으로 돌리면 그 뒤로 다른 사람은 로그인이 안 됩니다.
2. **DB를 따로 씁니다(권장: 점검·시연 연습처럼 값을 마음대로 바꿔야 할 때).** 별도 DB 이름과 `DB_URL`로 마이그레이션·시드·api를 돌립니다. 공용 `ai_care` DB와 컨테이너는 건드리지 않습니다(PR #277에서 쓴 방법).

   ```powershell
   docker exec ai-care-local-postgres-1 psql -U ai_care -d postgres -c "CREATE DATABASE ai_care_mycheck"
   ```

   이 터미널의 환경변수로 `DB_URL`(끝의 DB 이름만 `ai_care_mycheck`로)과 `SEED_*`를 주고 같은 터미널에서 실행합니다. 이미 설정된 환경변수가 `.env`·`.env.example`보다 앞섭니다.

   ```powershell
   pnpm db:migrate
   ```

   ```powershell
   pnpm db:seed
   ```

   api(와 worker)를 이 DB로 띄울 때는 같은 `DB_URL`을 주고, 큐 URL(`SQS_*`)과 Valkey 번호(`REDIS_URL` 끝의 `/번호`)도 다른 세션과 겹치지 않게 따로 만들어 줍니다. api는 `API_PORT`, worker는 `WORKER_PORT`도 바꿉니다. 끝나면 DB를 지웁니다.

   ```powershell
   docker exec ai-care-local-postgres-1 psql -U ai_care -d postgres -c "DROP DATABASE ai_care_mycheck WITH (FORCE)"
   ```

- 시드가 비밀번호를 바꿨는지는 실행 결과의 `passwordReset`(바뀐 로그인 ID 목록)으로 알 수 있습니다. 비어 있지 않으면 누군가 다른 값으로 돌린 것입니다.
- 시드 시험(`seed.db.test.ts`)은 `TEST_DB_URL`로 임시 DB를 만들었다 지우므로 이 문제가 없습니다.
