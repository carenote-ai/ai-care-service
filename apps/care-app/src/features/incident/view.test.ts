// 이슈 #131: 서버 응답을 화면 모양으로 옮기는 함수들. 권한·열람 범위는 서버 응답이 정하고, 이 함수들은 그 값을 옮기기만 합니다.
import { describe, expect, it } from "vitest";
import type { IncidentDetail } from "../../api/index.js";
import {
  actionPanel,
  call119Badge,
  call119Lapsed,
  cameraLines,
  contactViewRemaining,
  featureRows,
  genderLabel,
  recordActionPanel,
  relativeAgo,
  resultLabel,
  screenFor,
  statusBands,
  stepBadgeTone,
  stepLabel,
  stripContact,
  afterText,
  timerInfo,
} from "./view.js";

const NOW = Date.parse("2026-12-08T05:00:00Z");
const iso = (offsetSec: number) => new Date(NOW + offsetSec * 1000).toISOString();
const time = (t: string) => `T${t.slice(11, 16)}`;

function detail(overrides: Partial<IncidentDetail> = {}, permissions: Partial<IncidentDetail["myPermissions"]> = {}): IncidentDetail {
  return {
    id: "20000000-0000-4000-8000-000000000001",
    displayNo: "INC-0001",
    type: "FALL",
    status: "NOTIFYING_1ST",
    escalationMode: "STANDARD",
    isTest: false,
    detectedAt: iso(-60),
    recipient: { id: "r1", name: "홍○○", age: 84, gender: "F", addressRegion: "가상동", addressDetail: "가상로 1, 101호", phone: "010-0000-0000" },
    cameras: [{ deviceId: "d1", label: "거실", location: "LIVING_ROOM", isTracking: false }],
    detection: { score: 82, verification: "PASSED", features: { hipDropSpeed: 1.8, torsoAngleChangeDeg: 78 } },
    chain: { step: 1, timer: "READ", dueAt: iso(54), recheckResult: null, observation: { isRealtimeOk: true, postureSummary: null } },
    guardian: { isAlertEnabled: true, readAt: null },
    live: null,
    action: null,
    outcome: null,
    close: null,
    emergencyCall: null,
    lateBySec: null,
    resumedAt: null,
    assignees: [],
    report: null,
    myPermissions: { canAct: true, canExtendLive: false, view: "RESPONSE", contactViewUntil: null, canExtendContactView: false, ...permissions },
    ...overrides,
  } as IncidentDetail;
}

const acted = (by: string | null = "이○○") => ({ id: "a1", actionType: "ON_SITE" as const, actedBy: "u1", actedByName: by, actedAt: iso(-30) });

describe("screenFor: 서버의 view를 따르고, contactViewUntil이 지나면 사건 기록으로 바뀐다", () => {
  it("서버가 RECORD라고 하면 시각과 상관없이 사건 기록이다", () => {
    expect(screenFor(detail({}, { view: "RECORD" }), NOW)).toBe("RECORD");
  });
  it("RESPONSE이고 contactViewUntil이 없으면(진행 중) 시각이 흘러도 사건 대응이다", () => {
    expect(screenFor(detail(), NOW + 24 * 3600_000)).toBe("RESPONSE");
  });
  it("RESPONSE이고 contactViewUntil 전이면 사건 대응, 그 시각이 되면 사건 기록이다", () => {
    const d = detail({}, { contactViewUntil: iso(30) });
    expect(screenFor(d, NOW)).toBe("RESPONSE");
    expect(screenFor(d, NOW + 29_999)).toBe("RESPONSE");
    expect(screenFor(d, NOW + 30_000)).toBe("RECORD");
  });
  it("읽을 수 없는 시각은 사건 대응으로 둔다(서버 응답을 믿는다)", () => {
    expect(screenFor(detail({}, { contactViewUntil: "not-a-date" }), NOW)).toBe("RESPONSE");
  });
});

describe("stripContact: 주소와 전화번호를 지운다", () => {
  it("상세·전화번호·주소 오류 표시를 지우고 나머지는 그대로 둔다", () => {
    const d = detail({ recipient: { id: "r1", name: "홍○○", age: 84, gender: "F", addressRegion: "가상동", addressDetail: "가상로 1", phone: "010", addressError: true } });
    const stripped = stripContact(d);
    expect(stripped.recipient).toEqual({ id: "r1", name: "홍○○", age: 84, gender: "F", addressRegion: "가상동" });
    expect("addressDetail" in stripped.recipient).toBe(false);
    expect(d.recipient.addressDetail).toBe("가상로 1"); // 원본은 건드리지 않는다
  });
});

describe("actionPanel: 조치 버튼 3개의 상태", () => {
  it("진행 중이고 조치할 수 있으면 세 버튼이 모두 켜져 있다", () => {
    const panel = actionPanel(detail(), time);
    expect(panel.viewOnly).toBe(false);
    expect(panel.buttons.map((b) => [b.key, b.disabled])).toEqual([
      ["ON_SITE", false],
      ["FALSE_ALARM", false],
      ["CALL_119", false],
    ]);
  });
  it("도움 요청 사건은 119를 보내기 전에 조치를 묻지 않아 직접 대응·오탐·119 신고 버튼이 없다(명세 05장 ST-020 도움 요청 형태, 이슈 1033)", () => {
    const help = { type: "HELP_REQUEST" as const, emergencyCall: { trigger: "HELP_REQUEST" as const, isAccepted: true, acceptedAt: iso(-30) } };
    expect(actionPanel(detail({ ...help, status: "NOTIFYING_1ST" }), time)).toMatchObject({ viewOnly: false, buttons: [] });
    expect(actionPanel(detail({ ...help, status: "ESCALATED_119" }), time).buttons.map((b) => b.key)).not.toContain("ON_SITE");
    expect(actionPanel(detail({ ...help, status: "ESCALATED_119" }), time).buttons.map((b) => b.key)).not.toContain("FALSE_ALARM");
    expect(actionPanel(detail({ ...help, status: "ESCALATED_119" }), time).buttons.map((b) => b.key)).not.toContain("CALL_119");
    const withAction = actionPanel(detail({ ...help, status: "RESOLVED", action: acted() }), time);
    expect(withAction.buttons).toEqual([]);
    expect(withAction.actedText).toBe("이○○님이 T04:59에 조치했습니다(현장 대응)");
    // 조치할 수 없는 사람은 그대로 보기 전용이다
    expect(actionPanel(detail({ ...help, status: "ESCALATED_119" }, { canAct: false }), time)).toMatchObject({ viewOnly: true, buttons: [] });
  });
  it("119로 넘어간 도움 요청 사건에는 '끝내기' 버튼 하나만 있고, 취소 유예(HELP_GRACE) 중이거나 조치가 있으면 없다(이슈 1094)", () => {
    const help = { type: "HELP_REQUEST" as const, status: "ESCALATED_119" as const, emergencyCall: { trigger: "HELP_REQUEST" as const, isAccepted: true, acceptedAt: iso(-30) } };
    expect(actionPanel(detail(help), time).buttons).toEqual([{ key: "FINISH_HELP", label: "끝내기", disabled: false }]);
    // 접수 확인 전이어도 취소 유예가 아니면 끝낼 수 있다
    expect(actionPanel(detail({ ...help, emergencyCall: null }), time).buttons.map((b) => b.key)).toEqual(["FINISH_HELP"]);
    const grace = detail({ ...help, emergencyCall: null, chain: { ...detail().chain, step: null, timer: "HELP_GRACE" } });
    expect(actionPanel(grace, time).buttons).toEqual([]);
    expect(actionPanel(detail({ ...help, action: acted() }), time).buttons).toEqual([]);
    // 낙상 사건의 119 단계는 그대로
    expect(actionPanel(detail({ status: "ESCALATED_119" }), time).buttons.map((b) => b.key)).toEqual(["ON_SITE", "FALSE_ALARM"]);
  });
  it("canAct가 거짓이면 버튼 없이 보기 전용이다", () => {
    expect(actionPanel(detail({}, { canAct: false }), time)).toMatchObject({ viewOnly: true, buttons: [] });
  });
  it("다른 담당자가 조치한 뒤에는 현장 대응·오탐이 막히고 119 신고만 켜져 있다", () => {
    const panel = actionPanel(detail({ action: acted() }), time);
    expect(panel.actedText).toBe("이○○님이 T04:59에 조치했습니다(현장 대응)");
    expect(panel.buttons.map((b) => [b.key, b.disabled])).toEqual([
      ["ON_SITE", true],
      ["FALSE_ALARM", true],
      ["CALL_119", false],
    ]);
  });
  it("조치자 이름을 모르면 '다른 담당자'로 쓴다", () => {
    expect(actionPanel(detail({ action: acted(null) }), time).actedText).toContain("다른 담당자님이");
  });
  it("회복 확인 대기에는 '확인하고 끝내기'와 119 신고", () => {
    const panel = actionPanel(detail({ status: "RECOVERY_PENDING" }), time);
    expect(panel.buttons.map((b) => b.key)).toEqual(["CLOSE_RECOVERY", "CALL_119"]);
  });
  it("119로 넘어간 사건에는 현장 대응과 오탐만 있다", () => {
    const panel = actionPanel(detail({ status: "ESCALATED_119" }), time);
    expect(panel.buttons.map((b) => b.key)).toEqual(["ON_SITE", "FALSE_ALARM"]);
  });
});

describe("119 접수 뒤 조치로 끝난 사건(이슈 374, 12/9 시연 재점검 8번)", () => {
  const autoCall = { trigger: "NO_RESPONSE" as const, isAccepted: true, acceptedAt: iso(-60) };
  const manualCall = { trigger: "MANUAL" as const, isAccepted: true, acceptedAt: iso(-10) };
  const resolvedAfterAuto = () => detail({ status: "RESOLVED", action: acted(), emergencyCall: autoCall }, { contactViewUntil: iso(3600) });

  it("자동 119 뒤 현장 대응으로 RESOLVED가 돼도 배지 '119 신고됨'과 띠 '119에 자동 신고했습니다(모의)'가 남는다", () => {
    const d = resolvedAfterAuto();
    expect(stepLabel(d)).toBe("119 신고됨");
    expect(statusBands(d, time)).toEqual([{ id: "CALL_ACCEPTED", tone: "danger", icon: "information-fill", text: "119에 자동 신고했습니다(모의)" }]);
  });

  it("자동 119 뒤 조치한 사건에는 '119 신고' 버튼이 없고 조치 문구만 남는다", () => {
    const panel = actionPanel(resolvedAfterAuto(), time, NOW);
    expect(panel).toEqual({ viewOnly: false, actedText: "이○○님이 T04:59에 조치했습니다(현장 대응)", blockedText: null, buttons: [] });
  });

  it("수동 119로 끝난 사건은 배지는 남지만 '자동 신고' 띠는 없고, '119 신고' 버튼도 없다", () => {
    const d = detail({ status: "RESOLVED", action: { ...acted(), actionType: "CALL_119" }, emergencyCall: manualCall });
    expect(stepLabel(d)).toBe("119 신고됨");
    expect(statusBands(d, time)).toEqual([]);
    expect(actionPanel(d, time, NOW).buttons).toEqual([]);
    expect(actionPanel(d, time, NOW).actedText).toBe("이○○님이 T04:59에 조치했습니다(119 신고)");
  });

  it("끝난 사건에서 자동 119 접수가 확인되지 않았으면 배지 '119 접수 확인 필요'와 접수 안 됨 띠, '119 신고' 버튼이 있다(부록 B 278번)", () => {
    const d = detail({ status: "RESOLVED", action: acted(), emergencyCall: { ...autoCall, isAccepted: false, acceptedAt: null } }, { contactViewUntil: iso(3600) });
    expect(stepLabel(d)).toBe("119 접수 확인 필요");
    expect(statusBands(d, time)).toEqual([
      { id: "CALL_NOT_ACCEPTED", tone: "danger", text: "119 신고가 접수되지 않았습니다. 직접 119에 전화해 주세요", call: true },
    ]);
    expect(actionPanel(d, time, NOW).buttons.map((b) => [b.key, b.disabled])).toContainEqual(["CALL_119", false]);
  });

  it("실시간 연결이 끊기고 감지 폰의 자세 요약이 있으면 '실시간 연결 끊김. 감지 폰 보고: …' 띠가 보인다(F-ESC-11)", () => {
    const withSummary = (postureSummary: "LYING" | "SIT_OR_STAND" | "NOT_VISIBLE") =>
      detail({ status: "NOTIFYING_2ND", chain: { ...detail().chain, observation: { isRealtimeOk: false, postureSummary } } });
    expect(statusBands(withSummary("LYING"), time)).toEqual([{ id: "REALTIME_DOWN", tone: "info", text: "실시간 연결 끊김. 감지 폰 보고: 누워 있음" }]);
    expect(statusBands(withSummary("SIT_OR_STAND"), time)[0]?.text).toBe("실시간 연결 끊김. 감지 폰 보고: 앉거나 서 있음");
    expect(statusBands(withSummary("NOT_VISIBLE"), time)[0]?.text).toBe("실시간 연결 끊김. 감지 폰 보고: 사람이 보이지 않음");
  });

  it("실시간이 정상이거나 요약이 없거나 체인이 끝났으면 실시간 연결 끊김 띠가 없다", () => {
    expect(statusBands(detail(), time)).toEqual([]);
    expect(statusBands(detail({ chain: { ...detail().chain, observation: { isRealtimeOk: false, postureSummary: null } } }), time)).toEqual([]);
    expect(statusBands(detail({ status: "RESOLVED", chain: { ...detail().chain, observation: { isRealtimeOk: false, postureSummary: "LYING" } } }), time)).toEqual([]);
  });

  it("끝난 사건에서 접수가 확인됐으면 배지 '119 신고됨'이고 접수 안 됨 띠와 '119 신고' 버튼이 없다", () => {
    const d = resolvedAfterAuto();
    expect(stepLabel(d)).toBe("119 신고됨");
    expect(statusBands(d, time).map((b) => b.id)).not.toContain("CALL_NOT_ACCEPTED");
    expect(actionPanel(d, time, NOW).buttons).toEqual([]);
  });

  it("수동 119 접수가 확인되지 않았으면 배지 '119 접수 확인 필요'와 접수 안 됨 띠가 있고 '119 신고' 버튼은 없다", () => {
    const d = detail({ status: "RESOLVED", action: { ...acted(), actionType: "CALL_119" }, emergencyCall: { ...manualCall, isAccepted: false, acceptedAt: null } });
    expect(stepLabel(d)).toBe("119 접수 확인 필요");
    expect(statusBands(d, time).map((b) => b.id)).toEqual(["CALL_NOT_ACCEPTED"]);
    expect(actionPanel(d, time, NOW).buttons).toEqual([]);
  });

  it("stepBadgeTone: '119 접수 확인 필요'는 끝난 사건에서도 danger(목록과 같은 색), 끝난 사건의 '119 신고됨'은 information", () => {
    expect(stepBadgeTone({ status: "RESOLVED" }, "119 접수 확인 필요")).toBe("danger");
    expect(stepBadgeTone({ status: "RESOLVED" }, "119 신고됨")).toBe("information");
    expect(stepBadgeTone({ status: "ESCALATED_119" }, "119 신고됨")).toBe("danger");
    expect(stepBadgeTone({ status: "NOTIFYING_1ST" }, "1차")).toBe("information");
  });

  it("call119Badge: 기록이 없으면 null, 접수 확인이면 '119 신고됨', 아니면 '119 접수 확인 필요'", () => {
    expect(call119Badge(null)).toBeNull();
    expect(call119Badge(undefined)).toBeNull();
    expect(call119Badge({ isAccepted: true })).toBe("119 신고됨");
    expect(call119Badge({ isAccepted: false })).toBe("119 접수 확인 필요");
  });

  it("자동 119 접수가 확인되지 않은 채(접수 중·웹훅 실패) 조치로 끝나면 '119 신고'가 켜져 있어 다시 접수할 수 있다", () => {
    const failed = { ...autoCall, isAccepted: false, acceptedAt: null };
    const panel = actionPanel(detail({ status: "RESOLVED", action: acted(), emergencyCall: failed }, { contactViewUntil: iso(3600) }), time, NOW);
    expect(panel.buttons.map((b) => [b.key, b.disabled])).toEqual([
      ["ON_SITE", true],
      ["FALSE_ALARM", true],
      ["CALL_119", false],
    ]);
    // 오탐으로 끝난 뒤 다른 1·2차(ST-031)도 같다
    const dismissed = detail(
      { status: "DISMISSED", action: { ...acted(), actionType: "FALSE_ALARM" }, emergencyCall: failed },
      { view: "RECORD", call119Until: iso(60) },
    );
    expect(recordActionPanel(dismissed, NOW).buttons.map((b) => b.key)).toEqual(["CALL_119"]);
  });

  it("접수가 확인됐거나 수동 119이면(접수 전이어도) '119 신고'가 없다", () => {
    expect(actionPanel(detail({ status: "RESOLVED", action: acted(), emergencyCall: autoCall }), time, NOW).buttons).toEqual([]);
    const manualPending = { ...manualCall, isAccepted: false, acceptedAt: null };
    expect(actionPanel(detail({ status: "RESOLVED", action: { ...acted(), actionType: "CALL_119" }, emergencyCall: manualPending }), time, NOW).buttons).toEqual([]);
    const dismissedAccepted = detail(
      { status: "DISMISSED", action: { ...acted(), actionType: "FALSE_ALARM" }, emergencyCall: autoCall },
      { view: "RECORD", call119Until: iso(60) },
    );
    expect(recordActionPanel(dismissedAccepted, NOW).buttons).toEqual([]);
  });

  it("진행 중인데 접수 기록이 있으면(회복 확인 대기 등) '119 신고' 버튼을 빼고 나머지는 그대로 둔다", () => {
    expect(actionPanel(detail({ status: "RECOVERY_PENDING", emergencyCall: autoCall }), time).buttons.map((b) => b.key)).toEqual(["CLOSE_RECOVERY"]);
    expect(actionPanel(detail({ emergencyCall: autoCall }), time).buttons.map((b) => b.key)).toEqual(["ON_SITE", "FALSE_ALARM"]);
  });

  it("접수 기록이 없으면 지금처럼 조치 뒤에도 '119 신고'가 켜져 있다", () => {
    expect(actionPanel(detail({ status: "RESOLVED", action: acted() }), time, NOW).buttons.map((b) => [b.key, b.disabled])).toContainEqual(["CALL_119", false]);
  });
});

describe("statusBands: 체인 상태 띠", () => {
  it("회복 확인 대기: 움직임 확인 띠", () => {
    expect(statusBands(detail({ status: "RECOVERY_PENDING" }), time).map((b) => b.id)).toEqual(["RECOVERY"]);
  });
  it("119 접수가 확인되면 '자동 신고했습니다(모의)'를 보인다", () => {
    const bands = statusBands(detail({ status: "ESCALATED_119", emergencyCall: { trigger: "NO_RESPONSE" as const, isAccepted: true, acceptedAt: iso(0) } }), time);
    expect(bands).toEqual([{ id: "CALL_ACCEPTED", tone: "danger", icon: "information-fill", text: "119에 자동 신고했습니다(모의)" }]);
  });
  it("119 접수가 확인되지 않았거나 접수 정보가 없으면 '자동 신고' 문구 없이 직접 전화 안내와 전화 버튼만 보인다", () => {
    for (const emergencyCall of [{ trigger: "NO_RESPONSE" as const, isAccepted: false, acceptedAt: null }, null]) {
      const bands = statusBands(detail({ status: "ESCALATED_119", emergencyCall }), time);
      expect(bands).toHaveLength(1);
      expect(bands[0]).toMatchObject({ id: "CALL_NOT_ACCEPTED", call: true });
      expect(bands[0]!.text).not.toContain("자동 신고했습니다");
    }
  });
  it("진행 중 ESCALATED_119의 단계 배지: 접수 기록이 없으면 '119 신고됨', 접수 전이면 '119 접수 확인 필요'", () => {
    expect(stepLabel(detail({ status: "ESCALATED_119", emergencyCall: null }))).toBe("119 신고됨");
    expect(stepLabel(detail({ status: "ESCALATED_119", emergencyCall: { trigger: "NO_RESPONSE" as const, isAccepted: false, acceptedAt: null } }))).toBe("119 접수 확인 필요");
  });
  it("도움 요청의 취소 유예(다음 동작 HELP_GRACE)처럼 아직 119로 보내지 않았으면 '119 신고 대기'이고 색은 danger (이슈 170)", () => {
    const base = detail();
    const pending = detail({ type: "HELP_REQUEST", status: "ESCALATED_119", emergencyCall: null, chain: { ...base.chain, step: null, timer: "HELP_GRACE" } });
    expect(stepLabel(pending)).toBe("119 신고 대기");
    expect(stepBadgeTone(pending, "119 신고 대기")).toBe("danger");
    // 유예가 끝나 접수 기록이 생기면 기존 규칙(부록 B 278번)을 따른다
    expect(stepLabel({ ...pending, emergencyCall: { trigger: "HELP_REQUEST" as const, isAccepted: false, acceptedAt: null } })).toBe("119 접수 확인 필요");
    expect(stepLabel({ ...pending, emergencyCall: { trigger: "HELP_REQUEST" as const, isAccepted: true, acceptedAt: iso(0) } })).toBe("119 신고됨");
  });
  it("도움 요청의 취소 유예(HELP_GRACE) 동안은 아직 119로 보내지 않았으므로 '접수되지 않았습니다' 띠가 없다(이슈 1033)", () => {
    const base = detail();
    const pending = detail({ type: "HELP_REQUEST", status: "ESCALATED_119", emergencyCall: null, chain: { ...base.chain, step: null, timer: "HELP_GRACE" } });
    expect(statusBands(pending, time).map((b) => b.id)).toEqual([]);
    // 유예가 끝나 접수 기록이 생기면 접수 여부대로 띠를 보인다
    expect(statusBands({ ...pending, emergencyCall: { trigger: "HELP_REQUEST" as const, isAccepted: false, acceptedAt: null } }, time).map((b) => b.id)).toEqual(["CALL_NOT_ACCEPTED"]);
    expect(statusBands({ ...pending, emergencyCall: { trigger: "HELP_REQUEST" as const, isAccepted: true, acceptedAt: iso(0) } }, time).map((b) => b.id)).toEqual(["CALL_ACCEPTED"]);
  });
  it("늦게 도착한 기록: 감지 시각(받은 시각 − 늦은 시간)과 알림 시각(받은 시각)을 함께 보인다", () => {
    const bands = statusBands(detail({ detectedAt: iso(38 * 60), lateBySec: 38 * 60 }), time);
    expect(bands[0]!.text).toBe("늦게 도착한 기록입니다. 감지 T05:00 · 알림 T05:38");
  });
  it("복구 뒤 이어 간 사건 띠", () => {
    expect(statusBands(detail({ resumedAt: iso(-10) }), time).map((b) => b.id)).toEqual(["RESUMED"]);
  });
  it("평상시에는 띠가 없다", () => {
    expect(statusBands(detail(), time)).toEqual([]);
  });
});

describe("timerInfo·contactViewRemaining·stepLabel", () => {
  it("1차 알림 중에는 '조치까지', 상태를 볼 수 없음이면 '119까지', 2차이면 힌트가 붙는다", () => {
    expect(timerInfo(detail(), NOW)).toMatchObject({ label: "조치까지 0:54" });
    expect(timerInfo(detail({ status: "NOTIFYING_2ND", chain: { ...detail().chain, step: 2, timer: "UNOBSERVED" } }), NOW)).toMatchObject({
      label: "119까지 0:54",
      hint: "2차 담당자에게도 알렸습니다",
    });
  });
  it("남은 시간 아래 한 줄: 1차는 2차 담당자에게, 2차와 상태를 볼 수 없음은 119 신고, 단계를 모르면 없다(부록 B 322번)", () => {
    expect(timerInfo(detail(), NOW)).toMatchObject({ prefix: "조치까지", left: "0:54", after: "지나면 2차 담당자에게 알립니다" });
    expect(timerInfo(detail({ status: "NOTIFYING_2ND", chain: { ...detail().chain, step: 2 } }), NOW)?.after).toBe("지나면 119에 신고합니다");
    expect(timerInfo(detail({ chain: { ...detail().chain, timer: "UNOBSERVED" } }), NOW)).toMatchObject({ prefix: "119까지", after: "지나면 119에 신고합니다" });
    expect(afterText({ step: null, timer: null })).toBeUndefined();
  });
  it("재확인 중(RECHECK)이면 막대가 없고, READ·ACTION·UNOBSERVED는 그대로다", () => {
    const at = (timer: "READ" | "ACTION" | "UNOBSERVED" | "RECHECK") =>
      timerInfo(detail({ status: "NOTIFYING_2ND", chain: { ...detail().chain, step: 2, timer } }), NOW);
    expect(at("RECHECK")).toBeNull();
    expect(at("READ")?.prefix).toBe("조치까지");
    expect(at("ACTION")?.prefix).toBe("조치까지");
    expect(at("UNOBSERVED")?.prefix).toBe("119까지");
  });
  it("회복 확인 대기·끝난 사건에는 막대가 없다", () => {
    expect(timerInfo(detail({ status: "RECOVERY_PENDING" }), NOW)).toBeNull();
    expect(timerInfo(detail({ status: "RESOLVED" }), NOW)).toBeNull();
  });
  it("대응 중 남은 시간은 분 단위로 올린다. 시각이 지났으면 없다", () => {
    expect(contactViewRemaining(detail({}, { contactViewUntil: iso(61) }), NOW)).toBe("주소 보기 2분 남음");
    expect(contactViewRemaining(detail({}, { contactViewUntil: iso(0) }), NOW)).toBeNull();
    expect(contactViewRemaining(detail(), NOW)).toBeNull();
  });
  it("단계 배지", () => {
    expect(stepLabel(detail())).toBe("1차");
    expect(stepLabel(detail({ status: "ESCALATED_119" }))).toBe("119 신고됨");
    expect(stepLabel(detail({ status: "RESOLVED" }))).toBeNull();
  });
});

describe("표시용 문구", () => {
  it("카메라가 여러 대일 때만 좌표가 잡히는 카메라를 표시한다", () => {
    const many = detail({
      cameras: [
        { deviceId: "d1", label: "거실", location: "LIVING_ROOM", isTracking: false },
        { deviceId: "d2", label: "침실", location: "BEDROOM", isTracking: true },
      ],
    });
    expect(cameraLines(many)).toEqual([
      { label: "거실", isTracking: false },
      { label: "침실", isTracking: true },
    ]);
    expect(cameraLines(detail({ cameras: [{ deviceId: "d1", label: "거실", location: "LIVING_ROOM", isTracking: true }] }))[0]!.isTracking).toBe(false);
  });
  it("감지 뒤 지난 시간", () => {
    expect(relativeAgo(iso(-30), NOW)).toBe("방금 전");
    expect(relativeAgo(iso(-5 * 60), NOW)).toBe("5분 전");
    expect(relativeAgo(iso(-75 * 60), NOW)).toBe("1시간 15분 전");
  });
  it("특징값은 이름과 단위를 붙인다", () => {
    expect(featureRows({ hipDropSpeed: 1.8, torsoAngleChangeDeg: 78, boxRatioFlipped: true })).toEqual([
      { key: "hipDropSpeed", label: "엉덩이 하강 속도", value: "1.8 신체 길이/초", amount: "1.8", unit: "신체 길이/초" },
      { key: "torsoAngleChangeDeg", label: "몸통 각도 변화", value: "78°", amount: "78°" },
      { key: "boxRatioFlipped", label: "사람 영역 가로 전환", value: "예", amount: "예" },
    ]);
  });
  it("결과 배지 글자", () => {
    expect(resultLabel({ action: acted() })).toBe("현장 대응");
    expect(resultLabel({ action: null })).toBe("종료");
  });
});

describe("오탐으로 끝난 사건의 119 신고(서버가 준 call119Until로 판단, 화면에 시간을 직접 쓰지 않는다)", () => {
  const falseAlarm = (until: string | null | undefined) =>
    detail(
      { action: { id: "a1", actionType: "FALSE_ALARM", actedBy: "u1", actedByName: "이○○", actedAt: iso(-120) }, status: "DISMISSED" },
      { call119Until: until },
    );

  it("call119Until 전이면 119 신고만 켜져 있고, 그 시각이 되면 119 신고도 막히고 까닭이 보인다", () => {
    const d = falseAlarm(iso(60));
    const before = actionPanel(d, time, NOW);
    expect(before.buttons.map((b) => [b.key, b.disabled])).toEqual([
      ["ON_SITE", true],
      ["FALSE_ALARM", true],
      ["CALL_119", false],
    ]);
    expect(before.blockedText).toBeNull();
    const after = actionPanel(d, time, NOW + 60_000);
    expect(after.buttons.find((b) => b.key === "CALL_119")!.disabled).toBe(true);
    expect(after.blockedText).toContain("119 신고를 누를 수 없습니다");
  });

  it("서버가 시각을 주지 않았거나 읽을 수 없으면 시각으로 막지 않는다(서버의 409에 맡긴다)", () => {
    expect(call119Lapsed(falseAlarm(undefined), NOW + 99 * 3600_000)).toBe(false);
    expect(call119Lapsed(falseAlarm(null), NOW + 99 * 3600_000)).toBe(false);
    expect(call119Lapsed(falseAlarm("not-a-date"), NOW + 99 * 3600_000)).toBe(false);
  });

  it("현장 대응으로 끝난 사건의 119 신고는 시각으로 막지 않는다", () => {
    const d = detail({ action: acted() }, { call119Until: iso(-60) });
    expect(actionPanel(d, time, NOW).buttons.find((b) => b.key === "CALL_119")!.disabled).toBe(false);
  });

  it("지금 시각을 넘기지 않으면 막지 않는다(기존 호출과 같다)", () => {
    expect(call119Lapsed(falseAlarm(iso(-60)), undefined)).toBe(false);
  });
});

describe("사건 기록(ST-031)의 119 신고(다른 담당자가 오탐으로 끝낸 사건, 서버가 view: RECORD로 줌)", () => {
  const falseAlarm = (permissions: Partial<IncidentDetail["myPermissions"]>) =>
    detail(
      { action: { id: "a1", actionType: "FALSE_ALARM", actedBy: "u1", actedByName: "이○○", actedAt: iso(-120) }, status: "DISMISSED" },
      { view: "RECORD", ...permissions },
    );

  it("canAct가 참이고 call119Until 전이면 119 신고 하나만 켜져 있고, 그 시각이 되면 막히고 까닭이 보인다", () => {
    const d = falseAlarm({ call119Until: iso(60) });
    expect(recordActionPanel(d, NOW)).toEqual({ buttons: [{ key: "CALL_119", label: "119 신고", disabled: false }], blockedText: null });
    expect(recordActionPanel({ ...d, emergencyCall: { trigger: "MANUAL", isAccepted: true, acceptedAt: iso(0) } }, NOW)).toEqual({ buttons: [], blockedText: null });
    const after = recordActionPanel(d, NOW + 60_000);
    expect(after.buttons.map((b) => [b.key, b.disabled])).toEqual([["CALL_119", true]]);
    expect(after.blockedText).toBe("오탐으로 끝난 뒤 시간이 지나 119 신고를 누를 수 없습니다");
  });

  it("서버가 canAct나 call119Until을 주지 않으면(오탐을 누른 본인, 시간이 지난 사건, 1·2차가 아닌 담당자) 버튼이 없다", () => {
    const none = { buttons: [], blockedText: null };
    expect(recordActionPanel(falseAlarm({ canAct: false, call119Until: null }), NOW)).toEqual(none);
    expect(recordActionPanel(falseAlarm({ call119Until: null }), NOW)).toEqual(none);
    expect(recordActionPanel(falseAlarm({ canAct: false, call119Until: iso(60) }), NOW)).toEqual(none);
  });

  it("오탐이 아닌 조치로 끝난 사건의 사건 기록에는 버튼이 없다", () => {
    expect(recordActionPanel(detail({ action: acted(), status: "RESOLVED" }, { view: "RECORD", call119Until: iso(60) }), NOW)).toEqual({ buttons: [], blockedText: null });
    expect(recordActionPanel(detail({ action: null, status: "RESOLVED" }, { view: "RECORD" }), NOW)).toEqual({ buttons: [], blockedText: null });
  });
});

describe("genderLabel: 서버가 F/M이든 여/남이든 같은 글자", () => {
  it("여성·남성으로 보이고 모르는 값은 비웁니다", () => {
    expect([genderLabel("F"), genderLabel("여"), genderLabel("M"), genderLabel("남"), genderLabel("?")]).toEqual(["여성", "여성", "남성", "남성", ""]);
  });
});
