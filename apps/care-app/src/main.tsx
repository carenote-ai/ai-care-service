import { initTextScale } from "@ai-care/ui";
import "@ai-care/ui/styles.css";
import "./soft-preview.css"; // 로컬 미리보기 전용 (커밋하지 않음)
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App";
import { createRuntimeServices } from "./bootstrap";
import { PushRegistrar } from "./push/PushRegistrar";
import { PushTapNavigator } from "./push/PushTapNavigator";
import { SessionProvider } from "./session/SessionProvider";

// 기기에 저장된 글자 크기를 적용합니다(없으면 1배). 보호자 앱의 기본값과 "내 정보"의 글자 크기 항목은 화면 이슈가 정합니다.
initTextScale();

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
const services = await createRuntimeServices();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <SessionProvider services={services}>
        <PushRegistrar />
        <BrowserRouter>
          <PushTapNavigator />
          <App />
        </BrowserRouter>
      </SessionProvider>
    </QueryClientProvider>
  </StrictMode>,
);
