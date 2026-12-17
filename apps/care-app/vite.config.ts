/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { loadConfig } from "@ai-care/shared";
import { defineConfig, loadEnv } from "vite";

// 서버 없이 보는 목록의 보관 기한은 설정 파일(`config/detection.yaml`)의 값을 빌드 때 읽어 넣습니다(코드에 숫자를 두지 않음, 이슈 #124).
const offlineCacheDay = loadConfig().retention.offline_cache_day;
// 영상이 이만큼 끊기면 실시간 스켈레톤으로 바꿉니다(F-LIVE-04). 같은 이유로 설정 파일의 값을 빌드 때 읽어 넣습니다(#184).
const liveVideoFallbackSec = loadConfig().live.video_fallback_sec;
// 안부확인 입력 임시 저장을 지우는 기한(시간, F-VLOG-06). 같은 이유로 설정 파일의 값을 빌드 때 읽어 넣습니다(#186).
const draftHour = loadConfig().retention.draft_hour;

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

// 담당자·보호자 앱. CSS·글꼴·아이콘은 모두 빌드 묶음에 넣습니다(외부 주소에서 받지 않음).
// 앱 안에 넣는 긴급 화면(#124 뒤 조건)이 서버 없이 떠야 하므로 CSS·글꼴·아이콘을 묶음에 넣는 방식은 유지합니다(디자인 시스템 기준 문서 6장 6번).
//
// `base`는 `/`입니다. 상대 경로(`./`)면 `/incidents/1` 같은 깊은 주소를 바로 열거나 새로고침할 때 `/incidents/assets/…`를 요청해
// nginx의 SPA 대체가 HTML을 돌려주고 화면이 안 뜹니다(#382). 지금 APK는 원격 화면을 불러오므로(`capacitor.config.ts`의 `server.url`)
// 상대 경로가 필요 없습니다. 내장 화면이 생기면(#124) APK용 빌드만 상대 경로로 나눕니다.
//
// 서버 API에는 CORS를 열지 않습니다(운영은 앱과 API가 같은 도메인, 명세 06장 1). 그래서 mock 없이 로컬 서버에 붙일 때
// (`VITE_USE_MOCK_API=false`) 앱은 기본 주소 `/api/v1`을 부르고, 개발 서버·미리보기가 이 요청과 실시간 연결(WebSocket)을
// 로컬 API(`DEV_API_PROXY_TARGET`, 기본 `http://localhost:3000`)로 넘깁니다. 브라우저 입장에서는 같은 출처라 쿠키·`Origin` 검사도 그대로 돕니다.
export default defineConfig(({ mode }) => {
  const target = loadEnv(mode, process.cwd(), "").DEV_API_PROXY_TARGET || process.env.DEV_API_PROXY_TARGET || "http://localhost:3000";
  const proxy = { "/api/v1": { target, ws: true, changeOrigin: false } };
  return {
    base: "/",
    define: { __APP_VERSION__: JSON.stringify(version), __OFFLINE_CACHE_DAY__: JSON.stringify(offlineCacheDay), __LIVE_VIDEO_FALLBACK_SEC__: JSON.stringify(liveVideoFallbackSec), __DRAFT_HOUR__: JSON.stringify(draftHour) },
    plugins: [react(), tailwindcss()],
    server: { port: 5173, strictPort: true, proxy },
    preview: { port: 4183, strictPort: true, proxy },
    test: { environment: "jsdom" },
  };
});
