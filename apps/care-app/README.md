# 담당자·보호자 앱 (care-app)

Capacitor + React + Vite. 화면 구조와 규칙은 `docs/00-common/개발_작업_가이드.md`와 명세 05장을 따릅니다.

## 개발 서버

```bash
pnpm --filter @ai-care/care-app dev
```

개발 서버(`pnpm dev`)는 기본이 **mock 서버**입니다(`VITE_USE_MOCK_API`를 주지 않으면 mock). 서버 없이 화면을 볼 때 씁니다.

## 실제 로컬 서버에 붙이기

mock을 끄고 `pnpm --filter @ai-care/api dev`가 띄운 API에 붙일 때는 다음처럼 합니다(PowerShell 예시).

```powershell
$env:VITE_USE_MOCK_API = "false"
$env:DEV_API_PROXY_TARGET = "http://localhost:3000"   # API 주소. 기본값이 3000이라 같으면 생략
pnpm --filter @ai-care/care-app dev
```

- 서버 API에는 CORS를 열지 않습니다(운영은 앱과 API가 같은 도메인). 그래서 앱은 기본 주소 `/api/v1`을 부르고, 개발 서버(`vite.config.ts`의 `server.proxy`)가 요청과 실시간 연결(WebSocket, `/api/v1/realtime`)을 `DEV_API_PROXY_TARGET`으로 넘깁니다. 브라우저에서는 같은 출처라 쿠키와 `Origin` 검사도 그대로 돕니다.
- `VITE_API_BASE_URL`로 다른 도메인을 직접 부르면 CORS에 막힙니다. 시연은 CORS를 열지 않는 쪽으로 정했으므로(이슈 #280, 아래 "시연 PC 켜기") 이 변수를 쓰지 않습니다.
- 서버의 `WEB_ORIGINS`에는 앱을 여는 주소(`http://localhost:5173`)가 있어야 합니다(`infra/local/.env.example`에 있음).
- 시드 계정(`TEST-S01` 등)의 비밀번호는 저장소에 없습니다. `backend/api/src/seed/README.md`를 보세요.
- 시연 순서(서비스·시드·api·worker·시뮬레이터)는 `tools/device-simulator/README.md`를 보세요.

빌드한 결과물을 확인하는 `vite preview`(포트 4183)도 같은 프록시를 씁니다. 빌드 결과물은 `VITE_USE_MOCK_API=true`를 줄 때만 mock을 묶음에 넣습니다.

## 시연 PC 켜기 (구성 (a): 시연 PC의 개발 서버 프록시)

12/10 통합 리허설과 12/11 중간발표의 시연 구성입니다(이슈 #280, 2026-12-07 결정). **서버 API에는 CORS를 열지 않습니다.** 시연 PC 하나가 앱 개발 서버와 API를 함께 띄우고, 개발 서버가 `/api/v1`(HTTP와 WebSocket)을 같은 PC의 API로 넘깁니다. 브라우저도 시연 폰의 앱도 개발 서버 한 곳(5173)만 부르므로 같은 출처이고 CORS가 필요 없습니다.

```
PC 브라우저  http://localhost:5173 ───────────┐
시연 폰(APK) http://<PC 사설 IP>:5173 ─────────┴─> 개발 서버(5173) ──/api/v1 프록시──> API(3000)
```

시연 폰은 **두 대**(1차 담당자 `TEST-S01`, 2차 담당자 `TEST-W01`)입니다. 두 폰에 APK를 설치하고 각자 로그인해 알림 권한을 허용하는 순서와, 한 대뿐이거나 로그인하지 않았을 때 달라지는 점은 [`tools/demo/README.md`](../../tools/demo/README.md) 5·6장에 있습니다. 아래 그림과 표의 "시연 폰"은 두 대 모두에 해당합니다.

### 켜는 순서

저장소 루트에서 합니다. 값(`SEED_*` 비밀번호 등)은 각자의 `infra/local/.env`에만 적고 문서·PR·채팅에 쓰지 않습니다.

1. **처음 한 번:** 의존성을 깔고 앱이 쓰는 공용 패키지를 빌드합니다.

   ```powershell
   pnpm install --frozen-lockfile
   ```

   ```powershell
   pnpm turbo run build --filter=@ai-care/care-app^...
   ```

2. **로컬 서비스:** PostgreSQL·Valkey·큐를 띄웁니다.

   ```powershell
   pnpm local:up
   ```

3. **마이그레이션·시드:** `infra/local/.env.example`을 `infra/local/.env`로 복사해 `SEED_*` 값을 채운 뒤 실행합니다(`backend/api/src/seed/README.md`). 시드는 두 번 실행해도 중복되지 않습니다.

   ```powershell
   pnpm db:migrate
   ```

   ```powershell
   pnpm db:seed
   ```

4. **api와 worker:** 각각 다른 터미널에서 띄웁니다. 워커가 없으면 1차 알림 단계에서 멈춥니다(2차 알림·재확인·119 모의가 안 돕니다).

   - **`local:up`이 띄운 api·worker 컨테이너를 먼저 멈춥니다.** `pnpm local:up`은 api(3000)·worker(3001)·dlq-handler 컨테이너도 띄워서 `dev`와 포트가 겹칩니다. 컨테이너는 `NODE_ENV=production`이라 119 접수 함수가 꺼져 있어 시연에 쓰지 않습니다.

     ```powershell
     docker stop ai-care-local-api-1 ai-care-local-worker-1 ai-care-local-dlq-handler-1
     ```

   - **시연 프로필(`demo`)을 켭니다.** 저장소의 `config/detection.yaml`은 `profile: operation`(1·2차 60초, 재확인 30초)이고 저장소 값은 바꾸지 않습니다. 저장소 밖에 `profile: demo` 사본을 만들고 api·worker를 띄우는 **두 터미널 모두**에서 `DETECTION_CONFIG_PATH`로 그 사본을 줍니다(1·2차 15초, 재확인 10초). `pnpm --filter`는 패키지 폴더에서 실행되므로 절대 경로로 줍니다.

     ```powershell
     (Get-Content config/detection.yaml) -replace '^profile: operation', 'profile: demo' | Set-Content "$env:TEMP\detection.demo.yaml" -Encoding utf8
     ```

     ```powershell
     $env:DETECTION_CONFIG_PATH = "$env:TEMP\detection.demo.yaml"
     pnpm --filter @ai-care/api dev
     ```

     ```powershell
     $env:DETECTION_CONFIG_PATH = "$env:TEMP\detection.demo.yaml"
     pnpm --filter @ai-care/worker dev
     ```

   - 119(모의) 메시지의 접수 내역 링크 주소 `ADMIN_WEB_BASE_URL`은 `infra/local/.env.example`에 로컬 값(`http://localhost:5174`)으로 있습니다. 이 값이 비어 있으면 두 로그에 `관리자 웹 기본 주소가 없어 119 접수 함수를 켜지 않음`이 뜨고 119가 접수되지 않습니다.
   - 확인: 낙상 뒤 1차 알림에서 2차로 넘어가기까지 약 15초면 시연 프로필입니다(60초면 `operation`).

5. **앱 개발 서버(`--host`, mock 끔):** `--host`가 있어야 같은 Wi-Fi의 폰이 닿습니다. API 주소가 `http://localhost:3000`이 아니면 `DEV_API_PROXY_TARGET`을 바꿉니다.

   ```powershell
   $env:VITE_USE_MOCK_API = "false"
   $env:DEV_API_PROXY_TARGET = "http://localhost:3000"
   pnpm --filter @ai-care/care-app dev --host
   ```

6. **Windows 방화벽:** 폰이 `http://<PC 사설 IP>:5173`에 닿으려면 PC가 들어오는 5173을 받아야 합니다. 네트워크 종류가 "공용"이면 기본으로 막힙니다(확인: `Get-NetConnectionProfile`의 `NetworkCategory`). 막혀 있으면 관리자 권한 PowerShell에서 5173만 엽니다. API(3000)는 같은 PC 안에서 프록시가 부르므로 열 필요가 없습니다. 시연이 끝나면 규칙을 지웁니다.

   ```powershell
   New-NetFirewallRule -DisplayName "care-app dev 5173" -Direction Inbound -Protocol TCP -LocalPort 5173 -Action Allow -Profile Public
   ```

   ```powershell
   Remove-NetFirewallRule -DisplayName "care-app dev 5173"
   ```

7. **시드 기기 heartbeat:** 시드 기기 3대(안방·거실·시뮬레이터)가 모두 heartbeat를 보내야 홈의 대상자가 "정상"으로 보입니다. 다른 터미널에 계속 띄워 둡니다(`tools/device-simulator/README.md`).

   ```powershell
   pnpm --filter @ai-care/device-simulator simulate heartbeat --all-seed-devices --count 0
   ```

8. **시뮬레이터 각본:** 감지 앱 없이 낙상 한 번을 흘립니다(`tools/device-simulator/README.md`).

   ```powershell
   pnpm --filter @ai-care/device-simulator simulate fall --scenario lying
   ```

   ```powershell
   pnpm --filter @ai-care/device-simulator simulate fall --scenario recover
   ```

### 앱을 여는 두 경로

PC 사설 IP는 `Get-NetIPAddress -AddressFamily IPv4`나 `ipconfig`로 확인합니다(예: 192.168.x.x. 네트워크마다 달라서 문서와 `.env.example`에는 적지 않습니다).

| 경로 | 주소 | 로그인 방식 | 비고 |
|---|---|---|---|
| **PC 브라우저** | `http://localhost:5173` | 쿠키(`COOKIE`) | `WEB_ORIGINS`에 이미 있어 서버 설정이 필요 없고, 새로 고쳐도 로그인이 유지됩니다 |
| **시연 폰(APK)** | APK의 원격 화면 `http://<PC 사설 IP>:5173` | 응답 본문(`BODY`) | 아래 "APK 로그인". APK 만들고 설치하는 방법은 `android/README.md` |

폰에서는 APK를 열기 전에 폰 브라우저로 `http://<PC 사설 IP>:5173`이 열리는지 먼저 봅니다(안 열리면 같은 Wi-Fi인지, 위 방화벽을 먼저 확인).

### 시연 PC 주소와 `WEB_ORIGINS`

쿠키 로그인(웹)은 갱신·로그아웃처럼 **쿠키가 실리는 요청**에서 `Origin`을 `WEB_ORIGINS` 목록과 견줍니다(`backend/api/src/auth/cookie.ts`의 `assertWebRequest`). 로그인 요청 자체는 이 검사를 받지 않습니다. 그래서 목록에 없는 주소에서는 로그인은 되지만 **새로 고침 때 갱신이 401**이 되어 로그인이 풀립니다.

- PC 브라우저는 `http://localhost:5173`으로 열면 목록에 이미 있으므로 **아무것도 더하지 않아도 됩니다. 시연 PC의 브라우저는 이 경로를 씁니다.**
- 다른 PC의 브라우저가 `http://<PC 사설 IP>:5173`으로 열어야 한다면 그 주소를 `WEB_ORIGINS`에 더합니다. 값은 사설 IP가 네트워크마다 달라서 저장소(`infra/local/.env.example`)에는 적지 않고 각자 정합니다(형식은 `.env.example`의 주석). 주의: `pnpm --filter @ai-care/api dev`는 `infra/local/.env.example`만 읽고 `infra/local/.env`는 읽지 않습니다. 그래서 api를 띄우는 터미널에서 환경변수로 줍니다(이미 설정된 환경변수가 `--env-file`보다 앞섭니다). 기존 `localhost` 주소 네 개도 함께 적어야 하고, API를 다시 띄워야 반영됩니다.

  ```powershell
  $env:WEB_ORIGINS = "http://localhost:5173,http://localhost:5174,http://localhost:4183,http://localhost:4184,http://<PC 사설 IP>:5173"
  pnpm --filter @ai-care/api dev
  ```

- **알려진 한계:** 허용 목록에 `localhost`가 아닌 주소가 하나라도 있으면 서버가 쿠키에 `Secure`를 붙입니다(`shouldMarkCookieSecure`). 브라우저는 `http://localhost`가 아닌 `http` 주소에서는 `Secure` 쿠키를 저장하지 않으므로, `http://<PC 사설 IP>:5173`에서는 새로 고치면 로그인이 풀립니다(로그인 직후 화면 이동은 됩니다). 이를 고치려면 서버 코드(`shouldMarkCookieSecure`)와 보안 검토가 필요해 이 시연 구성에서는 하지 않았습니다. 시연 폰은 아래처럼 쿠키를 쓰지 않으므로 영향이 없습니다.

### APK 로그인

APK 안의 앱은 `BODY` 방식으로 로그인해서 `Origin` 검사를 받지 않습니다(`WEB_ORIGINS`에 폰 주소를 더하지 않아도 됩니다). 코드로 확인한 근거입니다.

1. `src/config/platform.ts`의 `tokenDelivery()`는 `Capacitor.isNativePlatform()`이 참이면 `BODY`, 아니면 `COOKIE`를 줍니다(`src/services.ts`가 이 값으로 로그인 요청을 만듭니다).
2. APK는 원격 주소(`server.url`)를 불러오지만, Capacitor Android는 네이티브 브리지(`native-bridge.js`)를 **문서가 시작될 때 원격 주소의 출처에 주입**합니다(`Bridge.java`의 `addDocumentStartJavaScript(…, allowedOrigin)`, `allowedOrigin`은 `server.url`의 출처). 주입된 브리지가 `window.Capacitor.isNativePlatform = () => true`를 만듭니다(Capacitor Android 9.1.0 소스).
3. 서버는 `tokenDelivery: "BODY"` 로그인에서 쿠키를 내보내지 않고, 갱신 토큰을 본문으로 주고받는 요청에는 `Origin` 검사를 하지 않습니다(`auth.routes.ts`의 `readRefreshToken`: 본문 토큰이면 `assertWebRequest`를 부르지 않음). `Origin` 없이 `BODY`로 로그인하면 200입니다(별도 DB로 띄운 API에 `curl`로 확인).
4. 이 경로는 폰의 WebView가 `DOCUMENT_START_SCRIPT` 기능을 지원해야 동작합니다(최신 Android System WebView면 지원). 지원하지 않으면 브리지가 원격 화면에 주입되지 않아 `COOKIE`로 로그인하게 됩니다.

**실제 폰에서 APK로 로그인하고 사건 화면을 여는 것은 아직 확인하지 못했습니다.** 시연 전에 사람이 확인합니다(폰 브라우저로 로그인되는 것과는 별개입니다. APK에서는 `chrome://inspect`로 `Capacitor.isNativePlatform()`이 `true`인지 볼 수 있습니다).


## 시험

```bash
pnpm turbo run build --filter=@ai-care/care-app^...
pnpm --filter @ai-care/care-app test
```
