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
- `VITE_API_BASE_URL`로 다른 도메인을 직접 부르면 CORS에 막힙니다. 그럴 때는 서버의 `WEB_ORIGINS`와 CORS를 먼저 정해야 합니다.
- 서버의 `WEB_ORIGINS`에는 앱을 여는 주소(`http://localhost:5173`)가 있어야 합니다(`infra/local/.env.example`에 있음).
- 시드 계정(`TEST-S01` 등)의 비밀번호는 저장소에 없습니다. `backend/api/src/seed/README.md`를 보세요.
- 시연 순서(서비스·시드·api·worker·시뮬레이터)는 `tools/device-simulator/README.md`를 보세요.

빌드한 결과물을 확인하는 `vite preview`(포트 4183)도 같은 프록시를 씁니다. 빌드 결과물은 `VITE_USE_MOCK_API=true`를 줄 때만 mock을 묶음에 넣습니다.

## 시험

```bash
pnpm turbo run build --filter=@ai-care/care-app^...
pnpm --filter @ai-care/care-app test
```
