import { initTextScale } from "@ai-care/ui";
import "@ai-care/ui/styles.css";
import "@ai-care/ui/phone.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App";
import { createRuntimeRecipientPhone, createRuntimeServices } from "./bootstrap";
import { OfflineListSync } from "./offline/OfflineListSync";
import { VisitLogDraftSync } from "./offline/VisitLogDraftSync";
import { PushRegistrar } from "./push/PushRegistrar";
import { PushSettingsReporter } from "./push/PushSettingsReporter";
import { PushTapNavigator } from "./push/PushTapNavigator";
import { RecipientPhonePushRegistrar } from "./recipientPhone/RecipientPhonePushRegistrar";
import { RecipientPhoneProvider } from "./recipientPhone/RecipientPhoneProvider";
import { SessionProvider } from "./session/SessionProvider";
import { UpdateRequiredGate } from "./version/UpdateRequiredGate";

// 기기에 저장된 글자 크기를 적용합니다(없으면 1배). 보호자 앱의 기본값과 "내 정보"의 글자 크기 항목은 화면 이슈가 정합니다.
initTextScale();

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
const services = await createRuntimeServices();
const recipientPhone = await createRuntimeRecipientPhone();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RecipientPhoneProvider session={recipientPhone}>
      <RecipientPhonePushRegistrar />
      <SessionProvider services={services}>
        <UpdateRequiredGate gate={services.versionGate ?? null} emergencyBand={services.emergencyBand ?? null} api={services.api}>
          <PushRegistrar />
          <PushSettingsReporter />
          <OfflineListSync store={services.offlineList ?? null} logs={services.offlineViewLogs ?? null} />
          <VisitLogDraftSync store={services.visitLogDraft ?? null} />
          <BrowserRouter>
            <PushTapNavigator />
            <App />
          </BrowserRouter>
        </UpdateRequiredGate>
      </SessionProvider>
      </RecipientPhoneProvider>
    </QueryClientProvider>
  </StrictMode>,
);
