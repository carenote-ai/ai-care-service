/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 관리자(운영팀) 웹. CSS·글꼴·아이콘은 빌드 묶음에 넣습니다(외부 주소에서 받지 않음).
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  server: { port: 5174, strictPort: true },
  preview: { port: 4184, strictPort: true },
  test: { environment: "jsdom" },
});
