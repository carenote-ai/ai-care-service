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
| 사건 | 이미 끝난 사건 둘: `FALL-20261203-0001`(`RESOLVED`, 방문), `FALL-20261205-0001`(`DISMISSED`, 오탐). 진행 중 사건은 넣지 않습니다 |
| 보고서 | 일일(12/01)·사건 보고서 각 1건, `PENDING_REVIEW` |

고정 ID와 로그인 ID는 `ids.ts`(`SEED_IDS`, `SEED_LOGIN_IDS`)에 있고, 사용자·대상자 ID는 앱 mock(`apps/care-app/src/mocks/fixtures.ts`)과 같습니다.

## 이후 이슈가 알아야 할 것

- **기기 토큰**: 시드는 `devices.token_id`만 넣습니다. 토큰은 `signDeviceToken({ deviceId, tokenId }, AUTH_JWT_SECRET)`(`backend/api/src/devices/device-token.ts`)로 만듭니다. `deviceId`는 `SEED_IDS.devices.*`, `tokenId`는 `SEED_DEVICE_TOKEN_IDS.*`입니다. 시뮬레이터 전용 기기(`SEED_IDS.devices.simulator`, `is_demo_mode_allowed` 켜짐)는 #92가 더했고, `tools/device-simulator`가 로컬 주소에서 이 토큰을 직접 만들어 씁니다(`tools/device-simulator/README.md`).
- **이미 있는 행은 고치지 않습니다**: 사건·알림·보고서·감사 로그는 지울 수 없는 표라서 시드는 지우고 다시 넣지 않고, 고정 ID가 있으면 건너뜁니다.
- 시드 사건의 표시 번호는 12/03·12/05 날짜입니다. 시뮬레이터가 만드는 사건과 겹치지 않습니다.
