// 앱이 켜져 있을 때의 푸시와 알림 누름을 `PushSource`로 잇는 부분(#125). 플러그인은 가짜입니다.
import { describe, expect, it, vi } from "vitest";
import { createNativePushSource, readLaunchTap, type NativePushEvents } from "./nativePush.js";

const NOTIF = "30000000-0000-4000-8000-000000000001";
const INCIDENT = "20000000-0000-4000-8000-000000000001";

function fakePlugin() {
  const listeners = new Map<string, (event: never) => void>();
  const remove = vi.fn(async () => {});
  const plugin = {
    addListener: vi.fn(async (event: string, cb: (event: never) => void) => {
      listeners.set(event, cb);
      return { remove };
    }),
  } as unknown as NativePushEvents;
  return { plugin, remove, emit: (event: string, payload: unknown) => listeners.get(event)?.(payload as never) };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("createNativePushSource.subscribe (앞에 있을 때 받은 FCM 데이터)", () => {
  it("FcmNotificationData 형식이면 그대로 넘기고, 아니면 버린다", async () => {
    const f = fakePlugin();
    const got: unknown[] = [];
    createNativePushSource(async () => f.plugin).subscribe((d) => got.push(d));
    await flush();
    f.emit("pushNotificationReceived", { data: { notificationId: NOTIF, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: INCIDENT } });
    f.emit("pushNotificationReceived", { data: { notificationId: "not-a-uuid", type: "INCIDENT_STEP", channel: "EMERGENCY" } });
    f.emit("pushNotificationReceived", {});
    expect(got).toEqual([{ notificationId: NOTIF, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: INCIDENT }]);
  });

  it("등록이 끝나기 전에 풀어도 듣기가 남지 않는다", async () => {
    const f = fakePlugin();
    const off = createNativePushSource(async () => f.plugin).subscribe(() => {});
    off();
    await flush();
    expect(f.remove).toHaveBeenCalledTimes(1);
  });
});

describe("createNativePushSource.onNotificationTap (알림을 눌러 들어옴)", () => {
  it("알림 ID와 사건 ID, 알림 종류를 넘긴다", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    createNativePushSource(async () => f.plugin).onNotificationTap!((t) => taps.push(t));
    await flush();
    f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: NOTIF, incidentId: INCIDENT, type: "INCIDENT_STEP", channel: "EMERGENCY" } } });
    expect(taps).toEqual([{ notificationId: NOTIF, incidentId: INCIDENT, notificationType: "INCIDENT_STEP" }]);
  });

  it("알림 종류가 contracts에 없는 값이면 그 값만 버리고 사건 화면으로는 보낸다(이슈 136)", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    createNativePushSource(async () => f.plugin).onNotificationTap!((t) => taps.push(t));
    await flush();
    f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: NOTIF, incidentId: INCIDENT, type: "DISPATCH_CHECK" } } });
    f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: NOTIF, incidentId: INCIDENT, type: "NOT_A_TYPE" } } });
    expect(taps).toEqual([
      { notificationId: NOTIF, incidentId: INCIDENT, notificationType: "DISPATCH_CHECK" },
      { notificationId: NOTIF, incidentId: INCIDENT },
    ]);
  });

  it("긴급 알림의 대상자 번호(UUID)를 함께 넘기고, UUID가 아니면 그 번호만 버린다", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    createNativePushSource(async () => f.plugin).onNotificationTap!((t) => taps.push(t));
    await flush();
    const recipientId = "33333333-3333-4333-8333-333333333333";
    f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: NOTIF, incidentId: INCIDENT, recipientId } } });
    f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: NOTIF, incidentId: INCIDENT, recipientId: "김순자" } } });
    expect(taps).toEqual([
      { notificationId: NOTIF, incidentId: INCIDENT, recipientId },
      { notificationId: NOTIF, incidentId: INCIDENT },
    ]);
  });

  it("ID가 없거나 UUID가 아니면 버린다", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    createNativePushSource(async () => f.plugin).onNotificationTap!((t) => taps.push(t));
    await flush();
    f.emit("pushNotificationActionPerformed", { notification: { data: { incidentId: INCIDENT } } });
    f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: "x", incidentId: INCIDENT } } });
    f.emit("pushNotificationActionPerformed", {});
    expect(taps).toEqual([]);
  });
});

describe("createNativePushSource.onNotificationTap (앱이 꺼진 동안 쌓인 누름, 이슈 124)", () => {
  it("화면이 듣기를 풀었다 다시 걸어도 플러그인 듣기는 하나이고 누름을 잃지 않는다", async () => {
    const f = fakePlugin();
    const source = createNativePushSource(async () => f.plugin);
    const taps: unknown[] = [];
    source.onNotificationTap!(() => {})();
    await flush();
    const data = { notificationId: NOTIF, incidentId: INCIDENT, type: "INCIDENT_STEP", channel: "EMERGENCY" };
    f.emit("pushNotificationActionPerformed", { notification: { data } });
    source.onNotificationTap!((t) => taps.push(t));
    expect(taps).toEqual([{ notificationId: NOTIF, incidentId: INCIDENT, notificationType: "INCIDENT_STEP" }]);
    expect(f.plugin.addListener).toHaveBeenCalledTimes(1);
    expect(f.remove).not.toHaveBeenCalled();
  });
});

describe("createNativePushSource.onNotificationTap (문서 추출 알림, 이슈 157)", () => {
  const VISIT_LOG = "40000000-0000-4000-8000-000000000001";

  it("`visitLogId`가 있으면 넘기고, 없으면 `null`로 넘기고, UUID가 아니면 버린다", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    createNativePushSource(async () => f.plugin).onNotificationTap!((t) => taps.push(t));
    await flush();
    const tap = (extra: object) => f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: NOTIF, type: "DOCUMENT_EXTRACTED", ...extra } } });
    tap({ visitLogId: VISIT_LOG });
    tap({});
    tap({ visitLogId: "x" });
    expect(taps).toEqual([
      { notificationId: NOTIF, type: "DOCUMENT_EXTRACTED", visitLogId: VISIT_LOG },
      { notificationId: NOTIF, type: "DOCUMENT_EXTRACTED", visitLogId: null },
    ]);
  });

  it("규칙 알림(VISIT_FLAG)은 `visitLogId`를 넘기고, 없거나 UUID가 아니면 버린다 (이슈 187)", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    createNativePushSource(async () => f.plugin).onNotificationTap!((t) => taps.push(t));
    await flush();
    const tap = (extra: object) => f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: NOTIF, type: "VISIT_FLAG", channel: "GENERAL", ...extra } } });
    tap({ visitLogId: VISIT_LOG });
    tap({});
    tap({ visitLogId: "x" });
    expect(taps).toEqual([{ notificationId: NOTIF, type: "VISIT_FLAG", visitLogId: VISIT_LOG }]);
  });
});

describe("묶음 알림 누름 (이슈 181)", () => {
  it("플러그인 누름의 bundle 표시를 넘기고, 없으면 싣지 않는다", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    createNativePushSource(async () => f.plugin).onNotificationTap!((t) => taps.push(t));
    await flush();
    f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: NOTIF, incidentId: INCIDENT, type: "INCIDENT_STEP", bundle: "true" } } });
    expect(taps).toEqual([{ notificationId: NOTIF, incidentId: INCIDENT, notificationType: "INCIDENT_STEP", bundle: true }]);
  });

  it("내장 화면 주소의 tapBundle=1도 읽는다", () => {
    expect(readLaunchTap(`?tapNotificationId=${NOTIF}&tapIncidentId=${INCIDENT}&tapBundle=1`)).toEqual({ notificationId: NOTIF, incidentId: INCIDENT, bundle: true });
    expect(readLaunchTap(`?tapNotificationId=${NOTIF}&tapIncidentId=${INCIDENT}&tapBundle=0`)).toEqual({ notificationId: NOTIF, incidentId: INCIDENT });
  });
});

describe("readLaunchTap (내장 화면을 켤 때 주소 쿼리의 알림 누름)", () => {
  const recipientId = "33333333-3333-4333-8333-333333333333";

  it("알림 ID·사건 ID·대상자 번호를 읽는다", () => {
    expect(readLaunchTap(`?tapNotificationId=${NOTIF}&tapIncidentId=${INCIDENT}&tapRecipientId=${recipientId}`)).toEqual({ notificationId: NOTIF, incidentId: INCIDENT, recipientId });
  });

  it("알림 종류(`tapType`)를 읽고, contracts에 없는 값이면 그 값만 버린다(이슈 136)", () => {
    expect(readLaunchTap(`?tapNotificationId=${NOTIF}&tapIncidentId=${INCIDENT}&tapType=DISPATCH_CHECK`)).toEqual({ notificationId: NOTIF, incidentId: INCIDENT, notificationType: "DISPATCH_CHECK" });
    expect(readLaunchTap(`?tapNotificationId=${NOTIF}&tapIncidentId=${INCIDENT}&tapType=x`)).toEqual({ notificationId: NOTIF, incidentId: INCIDENT });
  });

  it("대상자 번호가 UUID가 아니면 그 값만 버리고, 알림·사건 ID가 UUID가 아니면 버린다", () => {
    expect(readLaunchTap(`?tapNotificationId=${NOTIF}&tapIncidentId=${INCIDENT}&tapRecipientId=김순자`)).toEqual({ notificationId: NOTIF, incidentId: INCIDENT });
    expect(readLaunchTap(`?tapNotificationId=x&tapIncidentId=${INCIDENT}`)).toBeNull();
    expect(readLaunchTap("")).toBeNull();
  });

  it("처음 받는 쪽에 쿼리의 누름을 한 번 준다", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    const initial = { notificationId: NOTIF, incidentId: INCIDENT };
    createNativePushSource(async () => f.plugin, initial).onNotificationTap!((t) => taps.push(t));
    await flush();
    expect(taps).toEqual([initial]);
  });

  it("쿼리로 받은 알림과 같은 알림이 플러그인에서 또 오면 한 번 버리고, 다른 알림은 전한다", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    createNativePushSource(async () => f.plugin, { notificationId: NOTIF, incidentId: INCIDENT }).onNotificationTap!((t) => taps.push(t));
    await flush();
    const data = { notificationId: NOTIF, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: INCIDENT };
    f.emit("pushNotificationActionPerformed", { notification: { data } });
    expect(taps).toHaveLength(1);
    f.emit("pushNotificationActionPerformed", { notification: { data: { ...data, notificationId: "30000000-0000-4000-8000-000000000002" } } });
    expect(taps).toHaveLength(2);
  });
});

describe("createNativePushSource.onNotificationTap (사건이 없는 그 밖의 알림, 이슈 1072)", () => {
  const REPORT = "50000000-0000-4000-8000-000000000001";
  const RECIPIENT = "10000000-0000-4000-8000-000000000001";

  it("알림 종류와 실린 ID를 넘기고, 싣지 않은 ID는 `null`로 넘기고, 모르는 종류는 버린다", async () => {
    const f = fakePlugin();
    const taps: unknown[] = [];
    createNativePushSource(async () => f.plugin).onNotificationTap!((t) => taps.push(t));
    await flush();
    const tap = (data: object) => f.emit("pushNotificationActionPerformed", { notification: { data: { notificationId: NOTIF, ...data } } });
    tap({ type: "REPORT_PENDING", reportId: REPORT });
    tap({ type: "ASSIGNMENT_CHANGED", recipientId: RECIPIENT });
    tap({ type: "ACCOUNT_APPROVED" });
    tap({ type: "NOT_A_TYPE" });
    tap({});
    expect(taps).toEqual([
      { notificationId: NOTIF, type: "GENERAL", notificationType: "REPORT_PENDING", reportId: REPORT, visitLogId: null, recipientId: null },
      { notificationId: NOTIF, type: "GENERAL", notificationType: "ASSIGNMENT_CHANGED", reportId: null, visitLogId: null, recipientId: RECIPIENT },
      { notificationId: NOTIF, type: "GENERAL", notificationType: "ACCOUNT_APPROVED", reportId: null, visitLogId: null, recipientId: null },
    ]);
  });
});
