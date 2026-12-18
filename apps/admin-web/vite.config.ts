/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";

// 검증용 영상 분석(`AD-090`, #195)의 MediaPipe 실행 파일(wasm)을 같은 출처의 `/mediapipe/wasm/`로 내줍니다(외부 주소에서 받지 않음).
// 개발 서버·미리보기는 `node_modules`에서 바로 내주고, 빌드는 묶음에 복사해 넣습니다. 자세 모델 파일(`pose_landmarker_full.task`)은 저장소에 두지 않습니다(`public/mediapipe/`, README).
const MEDIAPIPE_WASM_DIR = fileURLToPath(new URL("./node_modules/@mediapipe/tasks-vision/wasm", import.meta.url));
const MEDIAPIPE_WASM_PATH = "/mediapipe/wasm/";

function mediapipeWasm(): Plugin {
  const serve = (middlewares: { use: (handler: (req: { url?: string }, res: { setHeader: (k: string, v: string) => void; end: (body: Buffer) => void; statusCode: number }, next: () => void) => void) => void }) =>
    middlewares.use((req, res, next) => {
      const name = req.url?.startsWith(MEDIAPIPE_WASM_PATH) ? req.url.slice(MEDIAPIPE_WASM_PATH.length).split("?")[0] : null;
      if (!name || !readdirSync(MEDIAPIPE_WASM_DIR).includes(name)) return next();
      res.setHeader("content-type", name.endsWith(".wasm") ? "application/wasm" : "text/javascript");
      res.end(readFileSync(`${MEDIAPIPE_WASM_DIR}/${name}`));
    });
  return {
    name: "mediapipe-wasm",
    configureServer(server) {
      serve(server.middlewares);
    },
    configurePreviewServer(server) {
      serve(server.middlewares);
    },
    generateBundle() {
      for (const name of readdirSync(MEDIAPIPE_WASM_DIR)) {
        this.emitFile({ type: "asset", fileName: `mediapipe/wasm/${name}`, source: readFileSync(`${MEDIAPIPE_WASM_DIR}/${name}`) });
      }
    },
  };
}

// 관리자(운영팀) 웹. CSS·글꼴·아이콘은 빌드 묶음에 넣습니다(외부 주소에서 받지 않음).
// `base`는 `/`입니다. 상대 경로(`./`)면 깊은 주소를 바로 열거나 새로고침할 때 assets를 못 찾아 화면이 안 뜹니다(#382).
//
// API는 같은 출처의 `/api/v1`로 부릅니다(운영은 `admin.carenote-ai.cloud/api`를 Ingress가 API로 넘김, infra/SPEC-apps.md).
// 로컬에서는 개발 서버·미리보기가 `/api/v1`을 로컬 API(`DEV_API_PROXY_TARGET`, 기본 `http://localhost:3000`)로 넘깁니다.
// 브라우저 입장에서 같은 출처라 갱신 토큰 쿠키(`SameSite=Strict`, `Path=/api/v1/auth`)와 `Origin` 검사가 운영과 같게 돕니다.
export default defineConfig(({ mode }) => {
  const target = loadEnv(mode, process.cwd(), "").DEV_API_PROXY_TARGET || process.env.DEV_API_PROXY_TARGET || "http://localhost:3000";
  const proxy = { "/api/v1": { target, changeOrigin: false } };
  return {
    base: "/",
    plugins: [react(), tailwindcss(), mediapipeWasm()],
    server: { port: 5174, strictPort: true, proxy },
    preview: { port: 4184, strictPort: true, proxy },
    // 한 시험 안에서 여러 번 기다리므로 시험 하나의 한도(testTimeout)도 기다림 한도(5초)보다 넉넉히 둡니다(#570).
    test: { environment: "jsdom", setupFiles: ["./vitest.setup.ts"], testTimeout: 15_000 },
  };
});
