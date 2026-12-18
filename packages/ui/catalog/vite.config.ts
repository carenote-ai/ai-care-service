import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// 부품 목록 화면(개발 전용). care-app·admin-web의 실행 빌드에는 들어가지 않습니다(#212).
// `pnpm --filter @ai-care/ui catalog`로 열고, `pnpm ui:snap`이 같은 설정으로 서버를 띄워 화면을 찍습니다.
const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  base: "/",
  plugins: [react(), tailwindcss()],
  server: { port: 5199, strictPort: true, host: "127.0.0.1" },
  build: { outDir: "../dist-catalog", emptyOutDir: true },
});
