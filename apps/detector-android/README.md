# 감지 앱 (Android, Kotlin)

돌봄 대상자 댁 폰에서 카메라로 관절 좌표를 뽑고 감지 이벤트를 서버로 보내는 앱입니다. 기능은 최소로 둡니다(카메라 → MediaPipe → 좌표 전송 → 송출 신호 시 송출).
이 앱 없이 쓰는 시뮬레이터는 `tools/device-simulator`(#92)에 있습니다.

## 빌드와 시험

Android Studio의 JDK(`JAVA_HOME`)와 Android SDK(`ANDROID_HOME`, 플랫폼 `android-37.0`)가 필요합니다(`.claude/dev-env/풀스택_개발환경.md`).
pnpm 작업과 따로, 이 폴더에서 Gradle로 빌드합니다.

```bash
./gradlew :app:testDebugUnitTest :app:assembleDebug :app:lintDebug
```

- 처음 빌드할 때 MediaPipe 자세 모델(`pose_landmarker_full.task`, float16)을 받아 해시를 확인한 뒤 `assets`에 넣습니다. 모델은 저장소에 올리지 않습니다.
- 섀도 낙상 모델(ONNX)은 APK에 넣지 않습니다. 감지 설정의 `detection.shadow.modelSha256`이 가진 모델과 다르면 `GET /devices/{deviceId}/shadow-model`로 받은 presigned URL에서 내려받아, SHA-256이 같을 때만 앱 전용 폴더(`noBackupFilesDir/shadow-model`)에서 바꿉니다(명세 03 F-DET-02 "모델 파일", 이슈 #651). 실패하면 가진 모델을 계속 씁니다.
- 홈 화면 앱 이름은 `돌봄 감지 <versionName>`입니다. `app/build.gradle.kts`의 `resValue`가 `version.properties`에서 만듭니다.
- `NoHardcodedNumbersTest`는 앱 코드에 숫자 상수가 없는지 봅니다(02 F-DEV-06). 0·1이 아닌 숫자는 설정으로 옮기거나, 설정값이 아닌 계산이면 그 줄에 `// 숫자 허용: 이유`를 적습니다.

## 개발 중 설치 화면 확인

기기 토큰 없이 설치 확인(`DT-030`)·감지를 켜는 경로는 없습니다. 로컬 서버에서 등록 QR을 발급해 에뮬레이터·실기기 카메라에 비춥니다.
개발 빌드는 `localhost`·`127.0.0.1`·`10.0.2.2`(에뮬레이터에서 PC)의 http 주소를 담은 QR을 받습니다. 에뮬레이터는 서버 주소를 `http://10.0.2.2:<포트>`로 둡니다. 다른 로컬 주소가 필요하면 `app/src/debug/res/xml/network_security_config.xml`에 따로 정해 더합니다.

## 설정값

타이머·임계값은 코드에 두지 않습니다.

- 앱은 서버 설정 `GET /devices/{deviceId}/config`(#95, 06장 3-9)만 씁니다. 감지 서비스가 켜질 때와 `detection.device.configPollMin`분마다 받고, 설치 확인(`DT-030`)도 받습니다. 받은 응답은 앱 전용 폴더(`noBackupFilesDir/device-config.json`)에 두고, 다시 켜면 그 설정으로 시작합니다(#627).
- 앱에 기본값은 없습니다. 설정을 한 번도 받지 못하면 감지(카메라)를 시작하지 않고 `DT-030`·`DT-040`에 연결 오류를 보입니다(F-DEV-06 3번).
- 감지 이벤트의 `configVersion`은 판정에 쓴 설정 응답의 값을 그대로 싣습니다. 서버는 지금·직전 버전만 받으므로 다른 값을 만들어 싣지 않습니다.
- 앱이 읽는 키는 `DeviceConfig.kt`·`DetectionRules.kt`의 `KEY_` 상수(응답 `detection` 아래 `절.camelCase키`)입니다. 단위 시험 때만 `generateTestDetectionConfig`가 `config/detection.yaml` `common`에서 그 키를 찾아 시험 자원을 만듭니다. 읽는 키가 yaml에 없으면 시험 빌드가 실패합니다.
- 낙상 점수의 시간대 맥락(`fall.timeContextWeight`, 03 F-DET-02)은 같은 설정 응답의 취침 시간대(`recipient.sleepStart`·`sleepEnd`, 한국 시간)와 `meta.serverTime`으로 정합니다. 응답을 받은 때의 기기 시각을 응답과 함께 저장하고, 그 차이를 더한 시각을 `Asia/Seoul`로 바꿔 판정합니다. 취침 시간대가 아니면 가점을 더하고 이벤트 `features.isSleepHours`에 `false`를 싣습니다. 취침 시간대나 서버 시각을 모르면 가점도 `isSleepHours`도 없습니다(#629).

## 내려받아 설치하기

main에서 `version.properties`가 바뀌거나 `apk` 워크플로를 수동 실행하면 서명한 release APK가 S3 `detect-app/`에 올라갑니다(`.github/workflows/apk.yml`, 명세 02 F-OPS-07 "APK 배포"). 같은 `versionCode`가 이미 있으면 올리지 않습니다. 새로 올리려면 `version.properties`의 `versionName`을 올립니다.

- 받는 링크: `https://carenote-ai.cloud/download/detect-app/latest.apk` (버전별 파일은 `.../detect-app/<versionCode>.apk`). 서버가 켜진 시간에만 받을 수 있습니다.
- 감지 앱은 앱 안에 받는 길이 없어 팀이 직접 설치합니다.

설치 순서:

1. 감지 폰에서 위 링크로 APK를 받습니다. "출처를 알 수 없는 앱 설치"를 브라우저(또는 파일 앱)에 한 번 허용해야 합니다.
2. 받은 파일을 열어 설치합니다. 이전 APK와 같은 서명 키이고 `versionCode`가 더 높을 때만 덮어 설치됩니다.
3. 앱을 열고 권한(`DT-010`)을 모두 허용한 뒤, 관리자 화면(`AD-043`)의 등록 QR을 찍습니다(`DT-020`). release 앱이 접속할 서버 주소는 빌드에 없고 이 QR에 담겨 옵니다(https 주소만 받음).
4. 아래 "설치할 때 지킬 것"을 따릅니다.

## 설치할 때 지킬 것

- 감지 폰은 **화면 잠금을 "없음"으로** 둡니다. `BOOT_COMPLETED`는 첫 잠금 해제 뒤에 오므로, 잠금이 있으면 재부팅 뒤 감지가 저절로 켜지지 않습니다.
- `DT-010`의 권한(카메라, 알림, 절전 모드 제외, 다른 앱 위에 표시)을 모두 허용합니다.

## 화면과 구성

| 위치 | 내용 |
|---|---|
| `pages/DT010PermissionActivity` | 권한: 카메라, 알림, 절전 모드 제외, 다른 앱 위에 표시(재부팅 뒤 자동 시작) |
| `pages/DT020RegisterActivity` | QR(ZXing)을 읽어 `POST /devices`로 기기 토큰을 받음. 토큰은 `storage/DeviceCredentialStore`(Android Keystore AES-GCM)에 둠. 개발 빌드만 `localhost`·`127.0.0.1`·`10.0.2.2`의 http 서버 주소 |
| `pages/DT030InstallCheckActivity` | 미리 보기 + 스켈레톤, 대상자 이름·동까지 주소(메모리에만), "이 댁이 맞습니까" 확인 뒤 설치 완료 |
| `pages/DT040RunningActivity` | 감지 중 화면. 오른쪽 위 구석을 길게 누르면 숨은 메뉴 |
| `service/DetectionService` | 카메라 포그라운드 서비스, "돌봄 진행 중" 고정 알림, 부분 wake lock, `START_STICKY` |
| `judge/FallJudge` | 자세 분류, 낙상 후보, 30초 무동작 확인, 점수. 결과는 `FallDetection`(전송은 #112) |
| `service/BootReceiver` | 재부팅·업데이트 뒤 감지 화면을 띄워 서비스를 다시 켬(`RestartPolicy`) |

## 낙상 판정 (`judge/`)

`FallJudge`가 좌표 묶음만 받아 자세와 낙상을 판정합니다(명세 03 F-DET-01·02). 카메라·Android를 쓰지 않아 JVM 단위 시험으로 돌립니다.

- 길이는 프레임 수가 아니라 프레임 시각으로 잽니다. fps가 바뀌거나 프레임이 빠져도 기준이 같습니다.
- 서버가 특징값으로 점수를 다시 계산합니다(`backend/api/src/devices/fall-verification.ts`). 점수 식을 고치면 `FallScore.kt`와 서버를 함께 고칩니다.
  두 쪽 시험이 `backend/api/src/devices/fixtures/`의 같은 파일을 읽습니다. 앱이 만드는 이벤트가 바뀌면 시험이 `app/build/fall-detected-payload.json`에 새 값을 쓰고 실패하므로, 확인한 뒤 그 파일로 바꿉니다.
- 시험 좌표는 직접 만든 합성 좌표만 씁니다. 실제 사람의 영상·좌표를 저장소에 올리지 않습니다.
- 공개 낙상 좌표로 낙상 후보를 세는 측정(`measure/RuleMeasureTest`)은 환경변수 `FALL_POSE_DATA_DIR`이 있을 때만 돌고 없으면 건너뜁니다. 방법과 결과는 `ml/fall-pose-training/reports/rule_measure.md`.

## release 서명

담당자 앱과 keystore 하나를 같이 쓰고 키만 따로 둡니다(명세 부록 B 256번). 환경변수 `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `DETECT_APP_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`로 받고, `ANDROID_KEYSTORE_PATH`가 없으면 서명 없이 빌드합니다.
