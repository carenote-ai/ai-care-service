# care-app Android 셸 (Capacitor)

담당자·보호자 앱의 Android 껍데기입니다(이슈 #124, 명세 F-OPS-07). 앱을 열면 **원격 주소의 care-app 웹 화면**을 불러옵니다(결정 `006` D6).
이 폴더는 Capacitor가 만든 Android 프로젝트이고, 웹 코드는 `apps/care-app/src/`에 있습니다.

원격 화면을 불러오지 못하면(서버 꺼짐, 5xx) APK에 넣은 연결 실패 화면(`CM-090` 최소 형태, `../offline/offline.html`)이 뜨고 "다시 시도"가 원격 주소를 다시 엽니다. 이 화면에서 뒤로 버튼을 누르면 앱을 나갑니다.
갱신 토큰, 서버 없이 보는 목록(1·2차 배정 대상자의 번호·이름·전화번호, 7일 기한), 안부확인 입력 임시 저장(`retention.draft_hour` 기한, 서버 저장 성공·로그아웃 때 삭제, #186)은 기기 암호화 저장소(`CareSecureStoragePlugin`, Android Keystore)에 둡니다. 내장 `offline.html`(FE까지 꺼진 경우)에는 아직 "임시 저장된 내용이 있습니다" 안내가 없습니다. 버전 확인(`CM-091`)은 아직 없습니다. **긴급 알림을 누르면 원격 화면이 아니라 APK에 넣은 웹 묶음(내장 `ST-020`)으로 엽니다**(아래 "내장 긴급 화면"). FE는 떠 있고 API 서버만 닿지 않을 때는 긴급 알림의 `recipientId`로 저장 목록에서 이름과 전화 걸기를 보여 주는 `CM-090`(긴급 형태, `src/pages/CM-090_ConnectionFailed`)이 뜹니다. 서버 없이 본 기록(전화번호를 보인 사실, ID와 시각만)은 암호화 저장소에 남겼다가 담당자로 로그인해 서버에 닿으면 `POST /offline-view-logs`로 올립니다. FE까지 꺼진 경우(내장 `offline.html`)의 이름 표시는 아직 없습니다.

## 빌드 값(환경변수)

주소와 허용 도메인은 코드에 쓰지 않고 빌드할 때 받습니다. `cap sync`가 값을 APK 안의 `capacitor.config.json`에 넣으므로, 값을 바꾸면 APK를 다시 만듭니다.
검사 규칙은 `apps/care-app/capacitor.config.ts`와 그 시험(`capacitor.config.test.ts`)에 있습니다.

| 이름 | 뜻 | 기본 |
|---|---|---|
| `CARE_APP_REMOTE_URL` | 원격 화면 주소(도메인과 포트까지만). **꼭 줘야 합니다** | 없음 |
| `CARE_APP_BUILD_PROFILE` | `demo`(시연용) 또는 `production`(운영용) | `production` |
| `CARE_APP_ALLOWED_HOSTS` | 앱 안에서 더 열 도메인(쉼표로 나눔, `*.도메인` 가능) | 비움 |

| | `production` | `demo` |
|---|---|---|
| 주소 | `https`만 | `https` 또는 같은 기기·같은 Wi-Fi(localhost, 사설 IP, `.local`)의 `http` |
| 웹뷰 디버깅(크롬 `chrome://inspect`) | 꺼짐 | 켜짐 |
| 로그 | 없음 | debug 빌드에서만 |

- 운영 주소는 `https://carenote-ai.cloud`입니다(인프라 12/1 확정, `docs/04-infra/풀스택_질문_답변_1204.md` 8장). 시연 주소는 개발 PC의 같은 Wi-Fi 주소입니다(예: `http://192.168.0.10:5173`).
- 원격 주소의 도메인은 앱 안에서 열리고, **그 밖의 주소는 폰의 외부 브라우저로 열립니다**(Capacitor 기본 동작). `CARE_APP_ALLOWED_HOSTS`에 적은 도메인도 앱 안에서 열리고 앱의 네이티브 기능에 닿으므로 비워 두는 것이 기본입니다.
- Capacitor는 도메인(와 `http`·`https`)만 견주고 포트는 견주지 않습니다. 같은 도메인의 다른 포트는 앱 안에서 열립니다.
- `http`는 **debug 빌드에서만** 통합니다(`app/src/debug/res/xml/network_security_config.xml`). release 빌드는 `app/src/main/res/xml/network_security_config.xml`이 항상 평문을 막습니다.

## APK 만들기

필요한 것: Node 24 이상, pnpm, JDK(Android Studio에 든 JDK 가능), Android SDK(`ANDROID_HOME`). 없으면 스크립트가 무엇이 없는지 알려 주고, 설치는 사람이 합니다(`.claude/dev-env/풀스택_개발환경.md`). 점검: `sh .claude/dev-env/check-fullstack.sh`.

저장소 루트에서 처음 한 번 `pnpm install`을 합니다. 스크립트가 care-app이 쓰는 저장소 안 패키지(`@ai-care/ui` 등)를 먼저 빌드하므로 따로 빌드하지 않아도 됩니다.

시연용(개발 PC의 같은 Wi-Fi 주소):

```bash
CARE_APP_BUILD_PROFILE=demo CARE_APP_REMOTE_URL=http://192.168.0.10:5173 pnpm --filter @ai-care/care-app android:apk
```

Windows PowerShell:

```powershell
$env:CARE_APP_BUILD_PROFILE="demo"; $env:CARE_APP_REMOTE_URL="http://192.168.0.10:5173"; pnpm --filter @ai-care/care-app android:apk
```

Windows에서는 스크립트가 `pnpm`(pnpm.CMD)과 `gradlew.bat`을 셸로 띄웁니다(`../scripts/command.ts`). Node는 `.cmd`·`.bat`을 셸 없이 띄우지 못하기 때문입니다.

운영 주소로 만든 debug APK(리허설용):

```bash
CARE_APP_REMOTE_URL=https://carenote-ai.cloud pnpm --filter @ai-care/care-app android:apk
```

결과: `apps/care-app/android/app/build/outputs/apk/debug/app-debug.apk`. 서명 키를 쓰지 않는 debug 빌드입니다.
웹 묶음과 설정만 갱신하려면 `pnpm --filter @ai-care/care-app android:sync`를 씁니다.

운영 배포용 서명 APK는 이 명령으로 만들지 않습니다. 명세 부록 B 256번의 GitHub Actions 워크플로(인프라 리뷰)가 서명 키(Secrets)로 만듭니다. 서명 키와 keystore는 저장소에 두지 않습니다.

### 운영 배포 (release, 이슈 #225)

- 워크플로: `.github/workflows/apk.yml`. main에서 `apps/care-app/package.json`의 `version`이 바뀌거나 수동 실행하면 서명된 release APK를 S3 `care-app/<versionCode>.apk`와 `care-app/latest.apk`로 올립니다. 같은 `versionCode`가 이미 있으면 올리지 않습니다. 새로 배포하려면 `version`을 올립니다.
- release 서명 값은 환경변수로만 받습니다: `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. `ANDROID_KEYSTORE_PATH`가 없으면 서명 없이(`app-release-unsigned.apk`) 빌드되고, 경로만 있고 나머지가 비면 빌드가 멈춥니다.
- `APP_DOWNLOAD_URL`(CM-091 업데이트 주소)을 주면 문자열 리소스 `app_download_url`로 들어갑니다. 로컬 빌드에서는 비어 있습니다.
- 버전 확인: `./gradlew -q :app:printAppVersion`
- 덮어 설치는 서명 키가 같고 `versionCode`가 더 클 때만 됩니다. 처음 배포하는 APK부터 운영 keystore로 서명하고, keystore를 잃지 않게 보관합니다.

## 시연 폰·에뮬레이터에 설치

1. 시연 PC를 켭니다. 실제 서버로 시연하는 구성(개발 서버 프록시, CORS 없음)은 `../README.md`의 "시연 PC 켜기"를 따릅니다(서비스·시드·api·worker·`dev --host`·방화벽). 서버 없이 시연하려면 `VITE_USE_MOCK_API=true`를 주고 `pnpm --filter @ai-care/care-app dev --host`만 띄웁니다(개발 서버는 기본이 mock입니다).
2. PC의 사설망 주소를 확인합니다(macOS: `ipconfig getifaddr en0`, Windows: `ipconfig`의 IPv4 주소). 폰 브라우저에서 `http://<그 주소>:5173`이 열리는지 먼저 봅니다. Windows에서 네트워크가 "공용"이면 방화벽이 5173을 막으므로, 개발 서버를 처음 켤 때 뜨는 창에서 허용하거나 네트워크를 "개인"으로 둡니다(명령으로 5173만 여는 방법은 `../README.md`).
3. 위 "시연용" 명령에 그 주소를 넣어 APK를 만듭니다.
4. 폰은 USB 디버깅을 켜고 연결합니다. `adb install -r apps/care-app/android/app/build/outputs/apk/debug/app-debug.apk` (또는 APK 파일을 폰으로 보내 설치).
5. **Android 17 이상 폰만:** 설정 → 애플리케이션 → 돌봄노트 → 권한 → **근처 기기**를 허용합니다. Android 17부터는 같은 Wi-Fi의 PC(사설 IP)에 붙으려면 로컬 네트워크 권한(`ACCESS_LOCAL_NETWORK`)이 필요하고, 없으면 `net::ERR_LOCAL_NETWORK_PERMISSION_MISSING`이 뜹니다. 시연(debug) 빌드에만 이 권한을 선언했고(`app/src/debug/AndroidManifest.xml`) 앱이 직접 묻지 않으므로 설정에서 한 번 켭니다. `adb reverse`로 `localhost`를 쓰면 필요 없습니다.
6. "돌봄노트" 앱을 엽니다. 로그인 화면이 보이면 성공입니다. 안 열리면 폰과 PC가 같은 Wi-Fi인지, PC 방화벽이 5173을 막지 않는지(네트워크가 "공용"이면 막힙니다. 여는 방법은 `../README.md`) 봅니다.
7. 앱 안의 로그인은 응답 본문(`BODY`) 방식이라 서버의 `WEB_ORIGINS`에 폰 주소를 더하지 않아도 됩니다(근거는 `../README.md`의 "APK 로그인"). 실제 폰(Android 17)에서 Wi-Fi로 로그인 화면이 뜨는 것까지 확인했습니다(2026-12-08).

에뮬레이터는 PC의 `localhost`를 직접 부르지 못합니다. `adb reverse tcp:5173 tcp:5173`을 실행하고 주소를 `http://localhost:5173`으로 만듭니다(`10.0.2.2` 주소는 에뮬레이터에 따라 연결되지 않을 수 있습니다).

## 팀원 폰에 설치(USB 없이) (이슈 #337)

시연 PC나 USB 없이, 팀원이 자기 폰(학원 Wi-Fi든 모바일 데이터든)에 설치해 배포 서버에 로그인해 보는 방법입니다. `/download/care-app/latest.apk`(#225·#226)가 열리기 전까지의 **임시 방법**입니다. 그 주소가 열리면 채널의 파일을 지우고 그 주소로 바꿉니다.

**나눠 주는 쪽(한 사람, 한 PC에서만)**

1. 배포 서버가 켜져 있는지, 켜 두는 시간이 언제인지 인프라 담당에게 확인하고 #337 댓글에 적습니다. 꺼져 있으면 APK를 설치해도 연결 실패 화면(`CM-090`)만 보입니다.
2. 운영 주소로 APK를 만듭니다. 프로필은 기본값(`production`)이라 `https`만 통하고 웹뷰 디버깅이 꺼집니다.

   ```bash
   CARE_APP_REMOTE_URL=https://carenote-ai.cloud pnpm --filter @ai-care/care-app android:apk
   ```

3. 만든 APK에 시연용 주소가 섞이지 않았는지 확인합니다. 아래 두 값이 나와야 합니다.

   ```bash
   unzip -p apps/care-app/android/app/build/outputs/apk/debug/app-debug.apk assets/capacitor.config.json | grep -E '"url"|webContentsDebuggingEnabled'
   ```

   `"url"`이 운영 주소 하나이고 `webContentsDebuggingEnabled`가 `false`여야 합니다. 아니면 나눠 주지 않습니다.
4. 팀 비공개 채널에만 올립니다. 링크나 파일을 팀 밖으로 보내지 않습니다. `demo` 프로필 APK나 PC 사설 주소로 만든 APK는 나눠 주지 않습니다(평문 `http`와 웹뷰 디버깅이 켜져 있음). 터널(ngrok 등)로 PC를 인터넷에 여는 방법은 보안 확인 전이라 쓰지 않습니다.

**받는 쪽(팀원)**

1. 채널에서 APK를 폰으로 받습니다.
2. 파일을 열면 "출처를 알 수 없는 앱 설치"를 막는다는 안내가 뜹니다. 안내의 설정 버튼으로 **받은 앱(브라우저나 파일 앱) 하나에만** 허용하고 돌아와 설치합니다. 설치가 끝나면 그 허용을 다시 끕니다.
3. Chrome이나 Play 프로텍트가 "유해할 수 있음"·"앱 검사" 경고를 띄우면, 출처가 팀 채널인 것을 확인한 뒤 "자세히" → "그래도 설치"를 고릅니다. 스토어 앱이 아니고 debug 서명이라 나타나는 경고입니다.
4. "돌봄노트"를 열어 로그인합니다. 담당자·보호자 계정은 역할별 홈으로 들어갑니다.
5. 알림 권한 안내(#97)가 뜨면 허용합니다. 허용하면 `push_tokens`에 그 사용자의 행이 생기고 긴급 알림(FCM, #125)을 받습니다. `google-services.json` 없이 만든 APK는 토큰이 만들어지지 않아 행이 생기지 않습니다(위 "푸시(FCM) 준비").

**서명 키가 다를 때**

debug APK는 만든 PC의 debug 키로 서명됩니다. Android는 서명 키가 다른 APK를 기존 앱 위에 덮어 설치하지 않습니다(설치 실패, `INSTALL_FAILED_UPDATE_INCOMPATIBLE`). 그래서 나눠 줄 APK는 한 PC에서만 만듭니다. 다른 PC에서 만든 APK로 바꿔야 하면 폰에서 돌봄노트를 지우고 다시 설치합니다(기기 저장소의 임시 저장 내용도 함께 지워집니다). 이것은 Android의 규칙이며, 이 문서를 쓴 때는 실제 폰에서 두 PC의 APK로 확인하지 않았습니다.

## 푸시(FCM) 준비 (이슈 #97, #125)

- **권한 설정(`CM-040`, #97)**: `CarePermissionsPlugin`이 알림·"긴급" 채널·절전 제외·방해 금지 예외 상태를 읽고 설정 화면을 엽니다. 방해 금지 예외와 절전 제외는 실기기에서 확인해야 합니다(제조사마다 화면이 다릅니다).
- `@capacitor/push-notifications`를 더했습니다. 로그인한 담당자·보호자 폰이 알림 권한을 묻고 FCM 토큰을 `POST /push-tokens`로 등록합니다(PC 브라우저는 아무것도 하지 않음).
- `app/build.gradle`은 `app/google-services.json`이 있을 때만 google-services 플러그인을 적용합니다. **파일이 없어도 빌드는 통과**하고, 이때는 FCM 토큰이 만들어지지 않아 등록되지 않습니다.
- `google-services.json`은 인프라가 발급하고 사람이 `apps/care-app/android/app/`에 넣습니다. 저장소에 올리지 않고 값을 문서·PR·로그에 쓰지 않습니다. 서버(워커)의 서비스 계정 키와 같은 Firebase 프로젝트의 것이어야 합니다.
- 알림 권한(`POST_NOTIFICATIONS`)은 main 매니페스트에 선언했습니다(Android 13 이상).
- **긴급 알림 수신(#125)**: 긴급 푸시는 FCM 데이터 메시지라 앱이 백그라운드이거나 꺼져 있으면 플러그인이 알림을 띄우지 않습니다. 그래서 `CareMessagingService`(`app/src/main/java/cloud/carenoteai/care/`)가 플러그인의 `MessagingService`를 이어받아 받습니다(매니페스트에서 플러그인 서비스는 `tools:node="remove"`로 지우고 이 서비스만 등록: 둘이 함께 있으면 한쪽만 메시지를 받습니다).
  - 앱이 앞에 있으면 플러그인에 넘겨 앱 안의 긴급 창이나 일반 푸시 띠가 뜹니다(시스템 알림 없음). 앞에 없으면 채널별 고정 문구로 띄웁니다. 긴급은 "긴급" 채널(`emergency`, 높은 중요도·소리·진동)에 "긴급 알림 · 확인이 필요합니다", 일반은 "일반" 채널(`general`)에 "새 알림이 있습니다"입니다. 알림 태그는 사건 ID(일반 알림에 사건 ID가 없으면 알림 ID)이고 번호는 채널과 관계없이 하나라, 같은 사건의 새 알림이 채널이 달라도 이전 알림을 바꿉니다. 같은 알림 ID는 한 번만 띄웁니다(`PushDisplayPolicy`, `ShownNotificationIds`).
  - 긴급 알림은 띄우기 전에 사건이 진행 중인지 확인하는 자리(`IncidentActiveCheck`)를 거칩니다. 도착 보고 연결은 #127이고, 그 전에는 늘 "모름"이라 띄웁니다. 끝났다고 확인된 사건만 띄우지 않습니다.
  - 알림을 누르면 알림 ID·종류와 사건 ID 또는 기록 ID(`visitLogId`)가 인텐트로 앱에 넘어갑니다. 사건 알림은 `ST-020`(보호자는 `GD-020`), 문서 추출 알림(`DOCUMENT_EXTRACTED`)은 `CW-031`(기록 ID가 없으면 `CW-030`)이 열립니다(`src/push/PushTapNavigator.tsx`).
  - 잠금 화면 전체 화면 알림(`setFullScreenIntent`)은 사용자 결정 전까지 쓰지 않습니다(PR #833 "확인이 필요한 점" 1). 잠금 화면에는 고정 문구 알림이 보이고(`VISIBILITY_PUBLIC`), 방해 금지 예외는 #97의 채널 설정입니다.
  - 채널은 앱을 열 때(`MainActivity`)와 푸시를 받을 때 만듭니다. Android는 채널을 만든 뒤 소리·중요도를 앱이 바꾸지 못하므로, 설정을 고쳤으면 앱을 지우고 다시 설치하거나 설정에서 채널을 직접 바꿉니다.
  - 네이티브 단위 시험: `cd apps/care-app/android && ./gradlew testDebugUnitTest`

### 실기기 확인 순서 (FCM)

1. 인프라가 준 `google-services.json`을 `apps/care-app/android/app/`에 넣습니다(커밋 금지). 워커의 서비스 계정 키와 같은 Firebase 프로젝트의 것이어야 합니다.
2. 위 "APK 만들기"의 시연용 명령으로 APK를 만들어 설치합니다.
3. 담당자 계정으로 로그인하고 알림 권한을 허용합니다(`push_tokens`에 행이 생김).
4. Firebase 콘솔의 "시험 메시지"는 알림 메시지라 앱이 꺼져 있으면 시스템이 직접 띄우고 `CareMessagingService`를 거치지 않습니다. 토큰과 Firebase 연결이 맞는지 보는 용도입니다(채널·고정 문구는 이 경로에서 확인되지 않음).
5. 긴급 알림 자체는 앱을 백그라운드로 두거나 끈 채 시뮬레이터로 낙상을 보내(워커가 FCM 데이터 메시지 발송, #98) 확인합니다: 소리·진동과 함께 "긴급" 채널 알림이 뜨고, 누르면 `ST-020`이 열리는지 봅니다.

## 파일

| 파일 | 설명 |
|---|---|
| `../capacitor.config.ts` | 빌드 값을 받아 Capacitor 설정을 만듭니다 |
| `../scripts/android.mjs` | 도구 점검 → 웹 묶음 → 연결 실패 화면 만들기 → `cap sync` → `gradlew assembleDebug` |
| `android/app/src/main/assets/embedded/capacitor.config.json` | 내장 화면 설정. `scripts/android.mjs`가 `cap sync` 뒤에 쓰며(추적하지 않음) 원격 주소가 없고 `CapacitorHttp`가 켜져 있습니다 |
| `../offline/offline.html` | 연결 실패 화면 틀. 빌드 때 원격 주소를 채워 `dist/offline.html`로 씁니다 |
| `app/build.gradle` | `versionName`을 `apps/care-app/package.json`의 `version`에서 읽습니다(웹의 `X-App-Version`과 같은 값) |
| `app/src/main/AndroidManifest.xml` | 자동 백업을 끕니다(갱신 토큰이 웹뷰 저장소에 들어가므로) |
| `app/src/debug/AndroidManifest.xml` | 시연(debug) 빌드에만 로컬 네트워크 권한(`ACCESS_LOCAL_NETWORK`)을 더합니다(Android 17) |

앱 아이콘과 시작 화면은 Capacitor 기본 그림입니다. 디자인이 정해지면 바꿉니다.

## 내장 긴급 화면 (`ST-020`)

긴급 채널 알림(`channel=EMERGENCY`, 알림 ID·사건 ID가 UUID)을 누르면 `MainActivity`가 원격 주소 없는 설정(`assets/embedded/capacitor.config.json`)으로 앱을 다시 시작해 APK 안의 웹 묶음을 `https://localhost`에서 엽니다. FE 서버가 꺼져 있어도 열리고, 서버가 살아 있어도 긴급 알림은 내장본으로 엽니다. 일반 알림은 원격 화면 그대로입니다.

- 왜 설정을 바꿔 시작하나: `server.url`이 있으면 Capacitor가 APK 안의 웹 묶음을 내주지 않고 원격 서버로 넘깁니다(연결 실패 화면 제외). 그래서 알림 누름만 원격 주소 없는 설정으로 시작합니다. 앱이 원격 화면으로 떠 있을 때 누르면 `recreate()`로 다시 시작합니다.
- 알림 값(알림 ID·사건 ID·대상자 번호)은 주소 쿼리로 넘기고(`EmbeddedLaunchPolicy`), 웹이 읽고 지웁니다(`takeLaunchTap`). 화면이 바뀌는 사이 푸시 플러그인의 누름 이벤트를 놓쳐도 같은 사건이 열립니다.
- 내장 화면은 API를 서버의 절대 주소로 부릅니다(`VITE_API_BASE_URL`, 빌드 때 원격 주소에서 채움). 서버에는 CORS를 열지 않으므로 이 설정에서만 `CapacitorHttp`를 켜 `fetch`를 네이티브 HTTP로 보냅니다.
- 내장 묶음은 APK를 만들 때의 FE입니다. 서버의 FE가 새로 배포돼도 앱을 업데이트하기 전에는 긴급 알림 화면이 옛 버전입니다(`CM-091`의 버전 검사가 서버 API를 막으면 업데이트 안내가 옵니다).
- 확인: 서버를 끈 에뮬레이터에서 `adb shell am start -n cloud.carenoteai.care/.MainActivity --es google.message_id m --es notificationId <uuid> --es type INCIDENT_STEP --es channel EMERGENCY --es incidentId <uuid> --es recipientId <uuid>`를 보내면 `CM-090`(이름·전화 걸기)이 뜹니다.
