import { initTextScale } from "@ai-care/ui";
import "@ai-care/ui/styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

// 기기에 저장된 글자 크기를 적용합니다(없으면 1배). 보호자 앱의 기본값과 "내 정보"의 글자 크기 항목은 화면 이슈가 정합니다.
initTextScale();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
