/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { defineConfig, loadEnv } from "vite";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

// 담당자·보호자 앱. CSS·글꼴·아이콘은 모두 빌드 묶음에 넣습니다(외부 주소에서 받지 않음).
// 앱 안에 넣는 긴급 화면이 서버 없이 떠야 하기 때문입니다(디자인 시스템 기준 문서 6장 6번).
//
// 서버 API에는 CORS를 열지 않습니다(운영은 앱과 API가 같은 도메인, 명세 06장 1). 그래서 mock 없이 로컬 서버에 붙일 때
// (`VITE_USE_MOCK_API=false`) 앱은 기본 주소 `/api/v1`을 부르고, 개발 서버·미리보기가 이 요청과 실시간 연결(WebSocket)을
// 로컬 API(`DEV_API_PROXY_TARGET`, 기본 `http://localhost:3000`)로 넘깁니다. 브라우저 입장에서는 같은 출처라 쿠키·`Origin` 검사도 그대로 돕니다.
export default defineConfig(({ mode }) => {
  const target = loadEnv(mode, process.cwd(), "").DEV_API_PROXY_TARGET || process.env.DEV_API_PROXY_TARGET || "http://localhost:3000";
  const proxy = { "/api/v1": { target, ws: true, changeOrigin: false } };
  return {
    base: "./",
    define: { __APP_VERSION__: JSON.stringify(version) },
    plugins: [react(), tailwindcss()],
    server: { port: 5173, strictPort: true, proxy },
    preview: { port: 4183, strictPort: true, proxy },
    test: { environment: "jsdom" },
  };
});
