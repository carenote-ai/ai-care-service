# 시연 PC 세팅 (12/10 리허설 · 12/11 중간발표)

발표 때 쓸 PC 한 대에 서버(api·worker), 앱 화면, 낙상 시뮬레이터를 모두 띄우고, 시연 폰 두 대(1차·2차 담당자, APK)가 같은 Wi-Fi로 그 PC에 붙는 구성입니다.
구성의 근거와 하나씩 켜는 방법은 [`apps/care-app/README.md`의 "시연 PC 켜기"](../../apps/care-app/README.md)에 있습니다. 이 문서는 **처음 세팅부터 시연 당일까지** 순서만 모읍니다.

> 화면만 확인하거나 고치는 경우(예: 디자인 수정)는 이 문서가 필요 없습니다. Node 24와 pnpm만 깔고 `pnpm install` → `pnpm build` → `pnpm --filter @ai-care/care-app dev`로 mock 화면을 엽니다.

## 1. 설치할 프로그램

| 프로그램 | 버전 | 쓰는 곳 |
|---|---|---|
| Git | 최신 | 저장소 받기 |
| Node.js | 24 이상 (`.nvmrc`) | 전부 |
| pnpm | 12.26.0 (`package.json`의 `packageManager`) | 전부. `corepack enable`로 맞춥니다 |
| Docker Desktop | 최신 | DB·큐·저장소 대체 컨테이너. Windows는 WSL도 필요 |
| Android Studio | 내장 JDK 사용 | 시연 APK 빌드, 폰 설치(`adb`). `ANDROID_HOME`을 SDK 폴더로 둡니다 |
| (선택) Ollama | - | 실제 LLM을 쓸 때만. 기본은 가짜 LLM(mock)이라 없어도 됩니다 |

설치 방법과 점검은 [풀스택 개발 환경](../../.claude/dev-env/풀스택_개발환경.md)을 따르고, `sh .claude/dev-env/check-fullstack.sh`로 확인합니다.

**운영체제:** 이 폴더의 명령(`demo-up.sh` 등)은 **macOS용**입니다. Windows PC면 명령 대신 [`apps/care-app/README.md`의 "시연 PC 켜기"](../../apps/care-app/README.md)를 PowerShell로 차례로 따릅니다(같은 일을 손으로 합니다).

## 2. 따로 받아야 하는 파일 3개 (저장소에 없음)

비밀값이 들어 있어 Git에 올리지 않습니다. **개인 메시지나 USB로만** 주고받고, 단톡방·노션·이슈·PR에 올리지 않습니다.

| 파일 | 둘 곳 | 내용 |
|---|---|---|
| `.env` | `infra/local/.env` | 시드 계정 비밀번호, 119(모의) Discord 웹훅, FCM 설정 등 |
| `firebase-sa.json` | `.secrets/firebase-sa.json` (저장소 루트, Git 무시) | 서버가 FCM 푸시를 보내는 서비스 계정 키 |
| `google-services.json` | `apps/care-app/android/app/google-services.json` (Git 무시) | APK가 FCM 토큰을 받는 설정. APK를 이 PC에서 만들 때만 필요 |

**받은 파일 넣기 (macOS).** 받은 세 파일을 한 폴더에 모아 둡니다. `.env`는 숨김 파일이 되지 않게 `env.txt`라는 이름으로 주고받습니다. 저장소 루트에서 실행하고, `SRC`만 받은 폴더 위치로 바꿉니다.

```bash
SRC=~/Desktop/시연-비밀파일
mkdir -p .secrets && chmod 700 .secrets \
  && cp "$SRC/env.txt" infra/local/.env \
  && cp "$SRC/firebase-sa.json" .secrets/firebase-sa.json && chmod 600 .secrets/firebase-sa.json \
  && cp "$SRC/google-services.json" apps/care-app/android/app/google-services.json \
  && git status --short && echo "넣기 끝"
```

- 마지막 `git status --short`에 세 파일(`.env`, `.secrets/`, `google-services.json`)이 나오지 않아야 합니다. 모두 Git 무시 대상이라는 뜻입니다. 나오면 커밋하지 말고 파일을 넘겨준 사람에게 알립니다.
- 넣은 뒤 받은 폴더는 지웁니다: `rm -rf ~/Desktop/시연-비밀파일`
- 숨김 파일(`.env`, `.secrets`)은 Finder에서 `⌘ + ⇧ + .`을 누르면 보입니다.
- Windows는 같은 세 자리에 탐색기로 복사하고, `env.txt`는 이름을 `.env`로 바꿉니다.

- `.env`를 받지 않고 새로 만들어도 됩니다: `cp infra/local/.env.example infra/local/.env` 뒤 `SEED_*` 비밀번호를 직접 정해 채우고, 아래 3장의 줄을 더합니다.
- `.secrets/`는 `.gitignore`에 있어 `git add`에 잡히지 않습니다. `git add -f`로 강제로 넣지 마세요. 저장소 폴더를 압축해 통째로 넘기면 키도 함께 넘어가니 주의합니다.

## 3. `infra/local/.env`에 있어야 하는 시연 값

키 이름만 적습니다. 값은 받은 `.env`에 있습니다.

```dotenv
# 119(모의)를 Discord 119 채널로 보냄. 없으면 tools/demo/demo-up.sh --console(로그에만 남김)로 켭니다
MOCK_119_PROVIDER=discord
DISCORD_119_WEBHOOK_URL=<받은 값>

# FCM 푸시. 경로는 저장소 루트 기준 상대 경로도 됩니다
PUSH_PROVIDER=fcm
GOOGLE_APPLICATION_CREDENTIALS=.secrets/firebase-sa.json
```

- 받은 `.env`의 `GOOGLE_APPLICATION_CREDENTIALS`가 다른 사람 PC의 절대 경로(`/Users/<이름>/...`)이면 위처럼 바꿉니다. 그대로 두면 `demo-up.sh`가 키 파일을 못 읽는다고 멈춥니다.
- `AUTH_JWT_SECRET`, `FIELD_ENCRYPTION_LOCAL_KEY`는 `.env.example`의 로컬 값 그대로 둡니다(이 PC 안에서만 쓰는 값. 운영 서버에는 쓰지 않음).

## 4. 처음 한 번

저장소 루트에서 합니다.

```bash
git pull
```

```bash
pnpm install --frozen-lockfile
```

Docker Desktop을 켠 뒤 컨테이너를 띄웁니다. DB 마이그레이션과 시드까지 이 명령이 이어서 합니다(`infra/local/.env`의 `SEED_*` 값이 먼저 채워져 있어야 합니다).

```bash
pnpm local:up
```

시드는 `TEST-A01`(관리자), `TEST-S01`(1차 담당자), `TEST-W01`(2차 담당자), `TEST-G01`(보호자) 계정과 가상 대상자·기기 3대를 넣습니다. 로컬 시드에만 가상대상자02~06과 시뮬레이터 기기 5대가 더 들어가고, 운영 시연 시드에는 없습니다. 비밀번호는 `.env`의 `SEED_*` 값입니다([시드 README](../../backend/api/src/seed/README.md)).

**(권장) DB·큐 포트를 같은 Wi-Fi에 열지 않기.** 기본 설정은 DB(5432) 등을 PC의 모든 네트워크에 엽니다. 학원 Wi-Fi에서는 저장소 루트에 `compose.override.yaml`을 만들어 이 PC 안에서만 열리게 합니다(개인 파일. 커밋하지 않음). `compose.yaml`과 같은 폴더에 있으면 자동으로 읽힙니다.

```yaml
services:
  postgres:  { ports: !override ["127.0.0.1:5432:5432"] }
  valkey:    { ports: !override ["127.0.0.1:6379:6379"] }
  elasticmq: { ports: !override ["127.0.0.1:9324:9324", "127.0.0.1:9325:9325"] }
  s3mock:    { ports: !override ["127.0.0.1:9090:9090"] }
  mailpit:   { ports: !override ["127.0.0.1:1025:1025", "127.0.0.1:8025:8025"] }
```

만든 뒤 `pnpm local:up`을 다시 실행하면 반영됩니다. 앱 화면(5173)은 시연 폰이 붙어야 하므로 그대로 열립니다.

## 5. 시연 APK 만들고 폰 두 대에 설치·로그인

APK에는 접속할 PC 주소가 빌드할 때 들어갑니다. **Wi-Fi가 바뀌어 PC 주소가 바뀌면 APK를 다시 만들어야 합니다.**

1. PC 주소 확인: macOS `ipconfig getifaddr en0`, Windows `ipconfig`의 IPv4 주소.
2. 빌드(주소 예: `192.168.0.10`):

   ```bash
   CARE_APP_BUILD_PROFILE=demo CARE_APP_REMOTE_URL=http://192.168.0.10:5173 pnpm --filter @ai-care/care-app android:apk
   ```

   결과: `apps/care-app/android/app/build/outputs/apk/debug/app-debug.apk`
폰은 두 대를 씁니다. 1차 담당자 폰과 2차 담당자 폰입니다.

3. 설치: 두 폰의 USB 디버깅을 켜고 연결해 **두 폰 모두**에 같은 APK를 설치합니다. `adb devices`로 번호를 보고 폰마다 `adb -s <번호> install -r <위 APK 경로>`(한 대만 연결했으면 `-s <번호>`는 없어도 됩니다).
4. Android 17 이상 폰은 설정 → 애플리케이션 → 돌봄노트 → 권한 → **근처 기기**를 허용합니다(두 폰 모두).
5. 1차 폰에서 앱을 열고 `TEST-S01`로 로그인한 뒤 **알림 권한을 허용**합니다(이때 푸시 토큰이 서버에 등록됨).
6. 2차 폰에서 앱을 열고 `TEST-W01`로 로그인한 뒤 **알림 권한을 허용**합니다. 비밀번호는 `.env`의 `SEED_*` 값입니다.

**폰이 한 대뿐이면** 두 계정이 동시에 알림을 받을 수 없습니다. 푸시 토큰은 폰(앱 설치)마다 하나이고, 서버는 같은 토큰이 다시 등록되면 소유 계정을 새로 로그인한 계정으로 바꿉니다(`push-tokens.service.ts`). 그래서 **마지막에 로그인한 계정만** 그 폰으로 알림을 받고, 다른 계정은 토큰이 없는 상태가 됩니다(어떻게 되는지는 6장). 앱의 로그아웃은 토큰을 지우지 않아, 로그아웃만 하고 다른 계정으로 로그인하지 않으면 그 폰은 앞 계정의 알림을 계속 받습니다. 위는 코드로 확인한 것이고 실제 폰에서는 확인 전입니다.

USB 케이블로 연결한 폰과 에뮬레이터는 Wi-Fi 대신 `adb reverse tcp:5173 tcp:5173`을 쓰고 주소를 `http://localhost:5173`으로 만들 수 있습니다(학원 망이 기기끼리 막을 때의 대안). 자세한 내용은 [`apps/care-app/android/README.md`](../../apps/care-app/android/README.md).

## 6. 시연 켜기·낙상·끄기 (macOS)

터미널 3개를 씁니다. 모두 저장소 루트에서 실행합니다.

| 터미널 | 명령 | 하는 일 |
|---|---|---|
| ① 끄기 | `tools/demo/demo-down.sh` | 이전에 켠 시연 서버와 3000·3001·5173 포트를 비움 |
| ② 켜기 | `tools/demo/demo-up.sh` | 공통 패키지 빌드 → api(3000)·worker(3001)·앱(5173, mock 끔)·기기 heartbeat·활동 요약 한 번. 켜진 동안 119·FCM 로그를 보여 줌 |
| ③ 낙상 | `tools/demo/demo-fall.sh` | 낙상 한 번(계속 누워 있음 → 1차·2차 무응답이면 재확인 뒤 119). 회복 각본은 `tools/demo/demo-fall.sh recover` |

- ②가 "준비됐습니다"와 폰 주소를 보여 줄 때까지 1~2분 걸립니다(공통 패키지 빌드).
- ③은 재확인이 끝날 때까지 끄지 않습니다. 중간에 끄면 119가 나가지 않습니다.
- 체인 시간은 [`demo-timings.env`](demo-timings.env)에서 바꿉니다(기본: 열람 대기 20초·재확인 10초라 아무도 누르지 않으면 낙상 → 약 20초 2차 → 약 50초 119. 화면을 연 뒤 조치를 저장할 때까지는 30초라, 열고 조치하지 않으면 119까지 최대 약 110초). 저장소의 `config/detection.yaml`은 바꾸지 않습니다.
- 위 시간은 1차·2차 담당자가 모두 폰에 로그인했을 때의 모습입니다(5장). 2차 담당자가 로그인하지 않았으면 그 발송은 실패로 처리됩니다(PR #572, 명세 F-ESC-04 2번: 푸시 토큰이 없으면 발송 실패). **DLQ 처리기(`dlq-handler`)가 119 접수 함수를 켠 채 도는 환경**(배포 서버)에서는 2차 단계에서 약 7초(2초·5초 뒤 재시도) 만에 재확인 없이 119(모의)가 됩니다(F-ESC-04: 2차 담당자 발송이 3번 실패하면 119). `pnpm local:up` 컨테이너는 DLQ 처리기가 돌아도 `NODE_ENV=production`이라 로컬 암호화 키를 쓰지 않아 119 접수 함수가 꺼져 있고, 모의 신고가 나오지 않습니다. `demo-up.sh`는 DLQ 처리기를 켜지 않고 `local:up`의 컨테이너도 멈추므로, **이 시연 구성에서는** 위 시간대로 재확인을 거쳐 119가 되고 2차 폰에 알림만 오지 않습니다(코드로 확인, 실행해 보지는 않음). 1차 담당자가 로그인하지 않은 경우도 같습니다: DLQ 처리기가 켜진 환경에서는 약 7초 만에 2차로 넘어가고, 이 시연 구성에서는 위 시간대로 넘어갑니다.
- 낙상은 몇 번이든 보낼 수 있습니다. 실제 설정은 같은 대상자의 자동 119를 하루 5건으로 막아(보안 SR-12) 6번째부터 "119 보류"(1·2차 동시 알림 → 5분 뒤 재확인)로 바뀌므로, 시연 사본에서만 이 상한을 `demo-timings.env`의 `EMERGENCY_CALL_MAX_PER_DAY`·`SYSTEM_CALL_MAX_COUNT`(1000)로 올립니다. ② 화면의 "119 상한" 줄로 확인합니다.
- 로그: `$TMPDIR/carenote-demo-logs/{api,worker,app,heartbeat,activity}.log`
- Discord 없이 확인하려면 `tools/demo/demo-up.sh --console`(119를 worker 로그에만 남김).

### 일일 리포트의 활동 요약 (#380)

감지 앱 대신 시뮬레이터가 활동 요약(1분 단위 자세 시간)을 보내야 일일 리포트(`SW-030`)의 "활동 요약"이 0분이 아니고 머리말 "어디서"가 "기록 없음"이 아닙니다.

- ②가 켜질 때 시드 기기 안방·거실의 **지난 3시간분**(지금 시각 바로 앞의 끝난 1시간부터)을 한 번 보냅니다. ② 화면에 "활동 요약: … 보냄"이 보이면 됩니다.
- 따로 보내려면(시간 수를 바꾸려면) 다른 터미널에서:

  ```bash
  pnpm --filter @ai-care/device-simulator simulate activity --hours 6
  ```

- 같은 시간대를 다시 보내도 서버에는 한 번만 남습니다(시간이 두 번 더해지지 않음).
- 그다음 보고서를 만듭니다. **같은 날짜의 일일 리포트는 한 번만 만들어지므로** 활동 요약을 보낸 뒤에 만듭니다.

  ```bash
  pnpm --filter @ai-care/api report:generate -- --recipient TEST-S01 --date 2026-12-11
  ```

- **주의 1 — 리포트를 먼저 만들면 0분으로 남습니다.** 같은 날짜의 일일 리포트는 다시 만들지 않습니다(#188). 그 날짜 리포트를 활동 요약보다 먼저 한 번이라도 만들었으면(리허설·시험 포함), 뒤에 활동 요약을 보내도 그 리포트는 활동 0분, "어디서" "기록 없음"인 채로 남습니다.
  - 확인: `report:generate` 전에 그 날짜 리포트가 이미 있는지 봅니다. 있으면 worker 로그에 "같은 날짜의 보고서가 있어 만들지 않음"이 찍히고 새로 만들어지지 않습니다.

    ```bash
    docker exec ai-care-local-postgres-1 psql -U ai_care -d ai_care -c "SELECT r.report_date, r.status FROM reports r JOIN recipients p ON p.id = r.recipient_id WHERE r.type = 'DAILY' AND p.recipient_code = 'TEST-S01' ORDER BY r.report_date DESC LIMIT 5"
    ```

- **주의 2 — 리허설은 발표 날짜를 쓰지 않습니다.** 리허설에서 리포트를 만들어 볼 때는 발표 날짜가 아닌 다른 날짜(`--date`)로 하거나 별도 DB에서 합니다. 별도 DB는 새 DB를 만들어 `DB_URL`을 그 DB로 두고 `pnpm db:migrate && pnpm db:seed` 뒤 같은 `DB_URL`로 `demo-up.sh`·`report:generate`를 실행합니다.
- **주의 3 — 자정 무렵에는 시간이 줄어듭니다.** 보내는 것은 "지금 바로 앞의 끝난 1시간부터 지난 3시간"입니다. 00:00~02:59에 켜면 그 가운데 일부가 전날로 들어가 그날 활동 시간이 줄어들고, 00:00~00:59에는 그날 시간이 0입니다(`--hours`를 늘려도 전날로만 늘어남). 발표 날 낮에 켭니다.
- 서버는 1시간 묶음이 정각이 아니거나, 아직 끝나지 않았거나, 끝난 지 24시간이 넘었으면 받지 않습니다(400). 그래서 지난 날짜의 활동은 시뮬레이터로 만들 수 없습니다.
- 값은 시연용 고정 모양입니다. 안방·거실 두 카메라를 합친 1시간이 누움 20분·앉음 25분·서 있음 5분·화면에 없음 10분이라, 3시간분이면 누움 60분·앉음 75분·서 있음 15분·화면에 없음 30분, "어디서"는 "안방, 거실"입니다(그날 안의 시간만 셈).
- 종합 상태의 "활동"은 값 목록이 아직 정해지지 않아 "기록 없음"으로 남습니다. 카메라별 활동 시간·가동률·시간대별 그래프도 이번 범위가 아닙니다.

## 7. 리허설 점검표

- [ ] PC 브라우저 `http://localhost:5173`에서 담당자 계정으로 로그인된다
- [ ] 폰 브라우저에서 `http://<PC 주소>:5173`이 열린다(안 열리면 같은 Wi-Fi인지, 폰 Wi-Fi가 켜져 있는지, PC 방화벽을 본다)
- [ ] 두 폰 모두 APK로 로그인(1차 폰 `TEST-S01`, 2차 폰 `TEST-W01`)하고 알림 권한을 허용했다
- [ ] (FCM 키 파일이 있을 때) `demo-fall.sh` 뒤 아무도 누르지 않고 2차까지 기다리면 ② 터미널의 1·2차 `FCM 발송 결과` 실패 수(`failed`)가 모두 0이고, `푸시 토큰이 없어 FCM으로 보내지 못함` 줄이 없다
- [ ] 앱을 백그라운드로 둔 두 폰에 "긴급" 알림이 소리와 함께 온다(1차 폰 먼저, 약 20초 뒤 2차 폰). 누르면 사건 대응 화면(`ST-020`)이 열린다
- [ ] 아무도 누르지 않으면 약 50초 뒤 Discord 119 채널에 모의 신고가 온다
- [ ] 폰에서 "조치"를 저장하면 체인이 멈춘다(2차·119로 넘어가지 않음)
- [ ] 리허설에서 리포트를 만들 때 발표 날짜를 쓰지 않았다(다른 `--date` 또는 별도 DB). 공용 DB에 발표 날짜 TEST-S01 일일 리포트가 아직 없다(위 "주의 1" 확인 명령)
- [ ] 발표 당일 순서: 낮에 `demo-up.sh` → ② 화면에 "활동 요약: … 보냄" 확인 → `report:generate --date <발표 날짜>`
- [ ] `report:generate` 뒤 일일 리포트(`SW-030`)의 활동 요약이 0분이 아니고 "어디서"가 "안방, 거실"이다

## 8. 발표가 끝나면

- `tools/demo/demo-down.sh`로 끄고, `pnpm local:down`으로 컨테이너를 내립니다.
- 받은 비밀 파일 3개를 지웁니다. 키를 넘겨준 사람은 Firebase 콘솔에서 서비스 계정 키를 폐기하고 새로 만드는 것을 권장합니다.
- `compose.override.yaml`을 만들었다면 그대로 둬도 됩니다(Git에 올라가지 않음).
