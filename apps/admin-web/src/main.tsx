import "@ai-care/ui/styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App";
import { createServices } from "./services";
import { SessionProvider } from "./session/SessionProvider";

const services = createServices();

// 관리자 웹에는 글자 크기 조절을 넣지 않습니다. 브라우저 확대를 씁니다(디자인 시스템 기준 문서 11-10).
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <SessionProvider services={services}>
        <App />
      </SessionProvider>
    </BrowserRouter>
  </StrictMode>,
);
