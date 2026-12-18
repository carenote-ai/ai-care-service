// 이슈 #127: 로그인 전 긴급 띠(05장 `CM-010` 7번, 02 F-AUTH-04 6번)와 보안 차단 때의 띠(05장 `CM-091`).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type EmergencyBandResponse } from "../../api/index.js";
import { emergencyBandTarget, type EmergencyBandTarget } from "../../push/emergencyBand.js";
import { createHarness, renderApp, type Harness } from "../../testing/renderApp.js";
import { UpdateRequiredGate } from "../../version/UpdateRequiredGate.js";
import { createVersionGate } from "../../version/versionGate.js";

afterEach(cleanup);

const NOTIFICATION_ID = "11111111-1111-4111-8111-111111111111";
const INCIDENT_ID = "22222222-2222-4222-8222-222222222222";
const closed = () => new ApiError("INCIDENT_ALREADY_CLOSED", "이미 종료된 사건입니다.", 409, null, null);

function band(minutesAgo: number): EmergencyBandResponse {
  return { maskedName: "김○순", detectedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() };
}

function target(token: string | null = "ack-1"): EmergencyBandTarget {
  return { notificationId: NOTIFICATION_ID, incidentId: INCIDENT_ID, ackToken: () => Promise.resolve(token) };
}

/** 띠를 볼 사건과 가짜 띠 조회를 넣은 앱. */
function withBand(getEmergencyBand: (incidentId: string, ackToken: string) => Promise<EmergencyBandResponse>, bandTarget = target()): Harness {
  const harness = createHarness();
  harness.services = { ...harness.services, emergencyBand: bandTarget, api: { ...harness.services.api, getEmergencyBand: vi.fn(getEmergencyBand) } };
  return harness;
}

const BAND_TEXT = "김○순 어르신에게 긴급 사건이 생겼습니다 · 3분 전";

describe("CM-010 로그인 전 긴급 띠", () => {
  it("긴급 알림을 눌러 로그인 화면에 오면 가린 이름, 지난 시간, 119 전화만 보인다", async () => {
    const harness = withBand(() => Promise.resolve(band(3)));
    renderApp("/login", harness);
    const section = await screen.findByRole("region", { name: "긴급 사건" });
    expect(within(section).getByText(BAND_TEXT)).toBeTruthy();
    expect(within(section).getByRole("link", { name: "119 전화" }).getAttribute("href")).toBe("tel:119");
    // 조치 버튼·다른 링크는 띠에 없습니다.
    expect(within(section).getAllByRole("link")).toHaveLength(1);
    expect(within(section).queryAllByRole("button")).toHaveLength(0);
    expect(harness.services.api.getEmergencyBand).toHaveBeenCalledWith(INCIDENT_ID, "ack-1");
    // 띠를 본 것은 열람(READ)으로 보내지 않습니다.
    expect(harness.server.notificationEvents).toHaveLength(0);
  });

  it("끝난 사건(409)이면 띠를 보이지 않는다", async () => {
    const harness = withBand(() => Promise.reject(closed()));
    renderApp("/login", harness);
    await waitFor(() => expect(harness.services.api.getEmergencyBand).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "긴급 사건" })).toBeNull();
  });

  it("띠를 보는 중에 사건이 끝나면 다시 물을 때 띠를 지운다", async () => {
    let ended = false;
    const harness = withBand(() => (ended ? Promise.reject(closed()) : Promise.resolve(band(3))));
    renderApp("/login", harness);
    expect(await screen.findByText(BAND_TEXT)).toBeTruthy();
    ended = true;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(screen.queryByRole("region", { name: "긴급 사건" })).toBeNull());
  });

  it("서버에 닿지 못하면 받은 띠를 그대로 둔다", async () => {
    let down = false;
    const harness = withBand(() => (down ? Promise.reject(new Error("network")) : Promise.resolve(band(3))));
    renderApp("/login", harness);
    expect(await screen.findByText(BAND_TEXT)).toBeTruthy();
    down = true;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(harness.services.api.getEmergencyBand).toHaveBeenCalledTimes(2));
    expect(screen.getByText(BAND_TEXT)).toBeTruthy();
  });

  it("확인 토큰이 없으면 서버에 묻지 않고 띠를 보이지 않는다", async () => {
    const harness = withBand(() => Promise.resolve(band(3)), target(null));
    renderApp("/login", harness);
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
    expect(harness.services.api.getEmergencyBand).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "긴급 사건" })).toBeNull();
  });

  it("로그인이 잠기면 띠에 잠금이 풀리기까지 남은 시간을 보인다", async () => {
    const harness = withBand(() => Promise.resolve(band(3)));
    renderApp("/login", harness);
    await screen.findByText(BAND_TEXT);
    fireEvent.change(screen.getByLabelText("로그인 ID"), { target: { value: "TEST-L01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    const section = await screen.findByRole("region", { name: "긴급 사건" });
    expect(await within(section).findByText("로그인 잠금이 풀리기까지 2분 남았습니다.")).toBeTruthy();
  });

  it("긴급 알림으로 들어오지 않았으면 띠가 없다", async () => {
    renderApp("/login");
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "긴급 사건" })).toBeNull();
  });
});

describe("CM-091 보안 차단 때의 긴급 띠", () => {
  it("보안 차단 버전이면 사건 중에도 긴급 띠와 업데이트 버튼만 보인다", async () => {
    const gate = createVersionGate();
    const getEmergencyBand = vi.fn(() => Promise.resolve(band(3)));
    render(
      <UpdateRequiredGate gate={gate} emergencyBand={target()} api={{ getEmergencyBand }}>
        <p>앱 화면</p>
      </UpdateRequiredGate>,
    );
    act(() => gate.report({ currentVersion: "0.1.0", requiredVersion: "0.2.0", reason: "SECURITY_BLOCKED" }));
    expect(await screen.findByText(BAND_TEXT)).toBeTruthy();
    expect(screen.getByRole("link", { name: "119 전화" })).toBeTruthy();
    expect(screen.queryByText("앱 화면")).toBeNull();
    expect(screen.queryByText("0.1.0")).toBeNull();
    expect(screen.queryByText("이 버전은 더 이상 쓸 수 없습니다.")).toBeNull();
  });

  it("최소 버전 미만(보안 차단 아님)이면 띠를 부르지 않는다", async () => {
    const gate = createVersionGate();
    const getEmergencyBand = vi.fn(() => Promise.resolve(band(3)));
    render(
      <UpdateRequiredGate gate={gate} emergencyBand={target()} api={{ getEmergencyBand }}>
        <p>앱 화면</p>
      </UpdateRequiredGate>,
    );
    act(() => gate.report({ currentVersion: "0.1.0", requiredVersion: "0.2.0", reason: null }));
    expect(await screen.findByText("0.1.0")).toBeTruthy();
    expect(getEmergencyBand).not.toHaveBeenCalled();
  });

  it("보안 차단인데 사건이 끝났으면 띠 없이 업데이트 안내를 보인다", async () => {
    const gate = createVersionGate();
    const getEmergencyBand = vi.fn(() => Promise.reject(closed()));
    render(
      <UpdateRequiredGate gate={gate} emergencyBand={target()} api={{ getEmergencyBand }}>
        <p>앱 화면</p>
      </UpdateRequiredGate>,
    );
    act(() => gate.report({ currentVersion: "0.1.0", requiredVersion: "0.2.0", reason: "SECURITY_BLOCKED" }));
    await waitFor(() => expect(getEmergencyBand).toHaveBeenCalled());
    expect(await screen.findByText("이 버전은 더 이상 쓸 수 없습니다.")).toBeTruthy();
    expect(screen.queryByText(BAND_TEXT)).toBeNull();
  });
});

describe("띠를 보일 사건", () => {
  it("사건 알림 누름만 띠 대상이고, 토큰은 그 알림 ID로 꺼낸다", async () => {
    const load = vi.fn(() => Promise.resolve("t"));
    const t = emergencyBandTarget({ notificationId: NOTIFICATION_ID, incidentId: INCIDENT_ID }, load);
    expect(t?.incidentId).toBe(INCIDENT_ID);
    expect(await t?.ackToken()).toBe("t");
    expect(load).toHaveBeenCalledWith(NOTIFICATION_ID);
    expect(emergencyBandTarget({ notificationId: NOTIFICATION_ID, type: "DOCUMENT_EXTRACTED", visitLogId: null }, load)).toBeNull();
    expect(emergencyBandTarget(null, load)).toBeNull();
  });
});
