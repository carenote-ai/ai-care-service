/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 관리자(운영팀) 웹. CSS·글꼴·아이콘은 빌드 묶음에 넣습니다(외부 주소에서 받지 않음).
// `base`는 `/`입니다. 상대 경로(`./`)면 깊은 주소를 바로 열거나 새로고침할 때 assets를 못 찾아 화면이 안 뜹니다(#382).
export default defineConfig({
  base: "/",
  plugins: [react(), tailwindcss()],
  server: { port: 5174, strictPort: true },
  preview: { port: 4184, strictPort: true },
  test: { environment: "jsdom" },
});
