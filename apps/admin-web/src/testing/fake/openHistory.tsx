import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { FakeServer } from "../fakeServer";
import { installHistoryFakes, type HistoryFakeOptions } from "./incidentHistory";

/** 관리자로 로그인된 브라우저에서 `path`를 엽니다(`AD-060`~`AD-062` 시험 공통). */
export function openHistory(path: string, options: HistoryFakeOptions = {}) {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  const state = installHistoryFakes(server, options);
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return { server, state };
}

export const gets = (server: FakeServer, prefix: string) => server.requests.filter((r) => r.method === "GET" && r.path.startsWith(prefix)).map((r) => r.path);
