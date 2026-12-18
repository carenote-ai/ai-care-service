// 이슈 #195 완료 조건을 화면 흐름으로 확인합니다(`AD-090` 검증용 영상 분석). 좌표 추출은 가짜를 넣습니다(jsdom은 영상을 못 돌림).
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { LANDMARK_COUNT, type TestAnalysisRequest, type TestAnalysisResponse } from "@ai-care/contracts";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider, useSession } from "../../session/SessionProvider";
import { error, FakeServer, json } from "../../testing/fakeServer";
import type { Extracted, ExtractOptions } from "../../features/validation/poseExtraction";
import { ValidationVideos } from "./ValidationVideos";

/** 로그인 확인이 끝난 뒤에만 화면을 보입니다(App이 하는 일). 끝나기 전에 부르면 인증 호출이 거절됩니다. */
function SignedIn({ children }: { children: ReactNode }) {
  return useSession().status === "authenticated" ? <>{children}</> : null;
}

// 시험용 가상 값입니다.
const SETTINGS = { profile: "operation", items: [{ key: "device.inference_fps", value: 5 }] };
const lm = Array.from({ length: LANDMARK_COUNT }, () => [0.5, 0.5, 0, 0.9] as [number, number, number, number]);
const extracted: Extracted = { imageWidth: 640, imageHeight: 480, frames: [{ t: 0, lm }, { t: 200, lm }], skippedFrames: 1 };
const ok = (data: unknown): Response => json(200, { data, meta: { traceId: "t" } });
const response = (outcome: TestAnalysisResponse["outcome"], isFall: boolean): TestAnalysisResponse => ({
  result: isFall ? "FALL_DETECTED" : "NOT_DETECTED",
  outcome,
  score: isFall ? 75 : null,
  features: null,
  confirmedAtMs: isFall ? 4200 : null,
  analyzedFrames: 2,
});

function setup(analyze: (body: TestAnalysisRequest) => Response, extractFile: (file: File, options: ExtractOptions) => Promise<Extracted> = async () => extracted) {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  server.on("GET", "/settings/detection", () => ok(SETTINGS));
  server.on("POST", "/test-analyses", (request) => analyze(request.body as TestAnalysisRequest));
  const view = render(
    <MemoryRouter>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <SignedIn>
          <ValidationVideos extractFile={extractFile} />
        </SignedIn>
      </SessionProvider>
    </MemoryRouter>,
  );
  return { server, view };
}

const chooseFiles = (names: string[]) =>
  fireEvent.change(screen.getByLabelText(/영상 파일/), { target: { files: names.map((name) => new File(["x"], name, { type: "video/mp4" })) } });
const start = () => fireEvent.click(screen.getByRole("button", { name: /분석 시작/ }));

afterEach(cleanup);

describe("AD-090 검증용 영상 분석", () => {
  it("메뉴 '검증용 영상'으로 열린다", async () => {
    const server = new FakeServer();
    server.signInFromOtherApp("TEST-A01");
    render(
      <MemoryRouter initialEntries={["/"]}>
        <SessionProvider services={createServices(server.fetch, "/api/v1")}>
          <App />
        </SessionProvider>
      </MemoryRouter>,
    );
    const nav = await screen.findByRole("navigation", { name: "관리자 메뉴" });
    const link = within(nav).getByRole("link", { name: "검증용 영상" });
    expect(link.getAttribute("href")).toBe("/validation-videos");
  });

  it("정답을 고르고 영상을 고를 때까지 분석을 시작할 수 없다", async () => {
    setup(() => ok(response("TRUE_NEGATIVE", false)));
    await screen.findByRole("heading", { name: "검증용 영상 분석", level: 1 });
    const button = screen.getByRole("button", { name: /분석 시작/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    chooseFiles(["a.mp4"]);
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "낙상" }));
    expect((screen.getByRole("button", { name: /분석 시작/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("좌표와 정답만 서버로 보낸다(영상 파일은 보내지 않음, 설정의 분석 프레임 수를 씀)", async () => {
    let seen: TestAnalysisRequest | null = null;
    let fps: number | null = null;
    const { server } = setup((body) => {
      seen = body;
      return ok(response("TRUE_POSITIVE", true));
    }, async (_file, options) => {
      fps = options.sampleFps;
      return extracted;
    });
    fireEvent.click(await screen.findByRole("radio", { name: "낙상" }));
    chooseFiles(["fall.mp4"]);
    start();
    expect(await screen.findByText("낙상으로 판정")).toBeTruthy();
    expect(fps).toBe(5);
    expect(seen).toEqual({ answer: "FALL", imageWidth: 640, imageHeight: 480, frames: extracted.frames });
    const post = server.requests.find((r) => r.path === "/test-analyses");
    expect(post?.method).toBe("POST");
    expect(JSON.stringify(post?.body)).not.toContain("fall.mp4");
  });

  it("결과 표에 영상별 판정·점수·정탐 구분을 보이고 정탐률·오탐률을 계산한다", async () => {
    const outcomes = [response("TRUE_POSITIVE", true), response("FALSE_NEGATIVE", false), response("FALSE_POSITIVE", true), response("TRUE_NEGATIVE", false)];
    let call = 0;
    setup(() => ok(outcomes[call++]));
    // 낙상 영상 둘(정탐 1, 미탐 1)
    fireEvent.click(await screen.findByRole("radio", { name: "낙상" }));
    chooseFiles(["f1.mp4", "f2.mp4"]);
    start();
    await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(1 + 2));
    // 일상 동작 영상 둘(오탐 1, 정상 1)
    fireEvent.click(screen.getByRole("radio", { name: "일상 동작" }));
    chooseFiles(["d1.mp4", "d2.mp4"]);
    start();
    await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(1 + 4));
    expect(screen.getByTestId("true-positive-rate").textContent).toBe("50.0%");
    expect(screen.getByTestId("false-positive-rate").textContent).toBe("50.0%");
    const row = screen.getByRole("rowheader", { name: "f1.mp4" }).closest("tr")!;
    expect(within(row).getByText("정탐")).toBeTruthy();
    expect(within(row).getByText("75")).toBeTruthy();
    expect(within(screen.getByRole("rowheader", { name: "d1.mp4" }).closest("tr")!).getByText("오탐")).toBeTruthy();
  });

  it("해당 영상이 없는 비율은 0%가 아니라 '계산 불가'로 보인다", async () => {
    setup(() => ok(response("TRUE_NEGATIVE", false)));
    await screen.findByTestId("true-positive-rate");
    expect(screen.getByTestId("true-positive-rate").textContent).toBe("계산 불가");
    expect(screen.getByTestId("false-positive-rate").textContent).toBe("계산 불가");
  });

  it("좌표를 뽑지 못하거나 서버가 거부한 영상은 그 줄에 이유를 적고 계속한다", async () => {
    let call = 0;
    setup(
      () => error(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다."),
      async () => {
        call += 1;
        if (call === 1) throw new (await import("../../features/validation/poseExtraction")).ExtractionError("NO_PERSON", "영상에서 사람을 찾지 못했습니다.");
        return extracted;
      },
    );
    fireEvent.click(await screen.findByRole("radio", { name: "일상 동작" }));
    chooseFiles(["none.mp4", "denied.mp4"]);
    start();
    expect(await screen.findByText("영상에서 사람을 찾지 못했습니다.")).toBeTruthy();
    expect(await screen.findByText("관리자 권한이 필요합니다.")).toBeTruthy();
    expect(screen.getByTestId("true-positive-rate").textContent).toBe("계산 불가");
  });

  it("결과 지우기로 표와 비율을 비운다", async () => {
    setup(() => ok(response("TRUE_NEGATIVE", false)));
    fireEvent.click(await screen.findByRole("radio", { name: "일상 동작" }));
    chooseFiles(["d.mp4"]);
    start();
    await screen.findByRole("rowheader", { name: "d.mp4" });
    fireEvent.click(screen.getByRole("button", { name: "결과 지우기" }));
    expect(screen.getByText("분석한 영상이 없습니다.")).toBeTruthy();
  });
});
