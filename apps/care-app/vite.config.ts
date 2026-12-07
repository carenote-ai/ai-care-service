/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

// 담당자·보호자 앱. CSS·글꼴·아이콘은 모두 빌드 묶음에 넣습니다(외부 주소에서 받지 않음).
// 앱 안에 넣는 긴급 화면이 서버 없이 떠야 하기 때문입니다(디자인 시스템 기준 문서 6장 6번).
export default defineConfig({
  base: "./",
  define: { __APP_VERSION__: JSON.stringify(version) },
  plugins: [react(), tailwindcss()],
  server: { port: 5173, strictPort: true },
  preview: { port: 4183, strictPort: true },
  test: { environment: "jsdom" },
});
