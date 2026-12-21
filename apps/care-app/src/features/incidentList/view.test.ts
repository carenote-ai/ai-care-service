import { describe, expect, it } from "vitest";
import type { IncidentListItem } from "../../api/index.js";
import { DEFAULT_FILTERS, activeFilterCount, filtersFromSearch, incidentListPath, periodFrom, toKstIso, toListQuery } from "./filters.js";
import { stepLabel } from "../incident/view.js";
import { STATUS_LABEL, actionText, cameraText, dedupeById, emergencyCallBadge, groupByDay, groupIncidents, isResponding, outcomeText, statusText } from "./view.js";

const NOW = Date.parse("2026-12-08T05:00:00Z"); // KST 14:00

function item(id: string, patch: Partial<IncidentListItem> = {}): IncidentListItem {
  return {
    id,
    displayNo: `FALL-${id}`,
    type: "FALL",
    status: "RESOLVED",
    isTest: false,
    detectedAt: new Date(NOW - 3600_000).toISOString(),
    recipient: { id: "r1", name: "홍○○" },
    cameras: [{ deviceId: "d1", label: "거실", location: "LIVING_ROOM", isTracking: true }],
    chain: { step: "FIRST", timer: null, dueAt: null },
    action: null,
    outcome: null,
    closeMethod: null,
    myPermissions: { view: "RECORD", contactViewUntil: null },
    ...patch,
  } as IncidentListItem;
}

describe("사건 목록 묶음", () => {
  it("진행 중, 대응 중, 지난 사건으로 나누고 지난 사건은 최신순이다", () => {
    const until = new Date(NOW + 60_000).toISOString();
    const groups = groupIncidents(
      [
        item("old", { detectedAt: new Date(NOW - 7200_000).toISOString() }),
        item("new", { detectedAt: new Date(NOW - 600_000).toISOString() }),
        item("respond", { myPermissions: { view: "RESPONSE", contactViewUntil: until } }),
        item("active", { status: "NOTIFYING_1ST" }),
      ],
      NOW,
    );
    expect(groups.active.map((i) => i.id)).toEqual(["active"]);
    expect(groups.responding.map((i) => i.id)).toEqual(["respond"]);
    expect(groups.past.map((i) => i.id)).toEqual(["new", "old"]);
  });

  it("대응 중은 서버가 준 시각 전에만이고(시각 정각은 지난 것), 시각이 없거나 기록 화면이면 아니다", () => {
    const at = new Date(NOW).toISOString();
    expect(isResponding(item("a", { myPermissions: { view: "RESPONSE", contactViewUntil: at } }), NOW - 1)).toBe(true);
    expect(isResponding(item("a", { myPermissions: { view: "RESPONSE", contactViewUntil: at } }), NOW)).toBe(false);
    expect(isResponding(item("a", { myPermissions: { view: "RESPONSE", contactViewUntil: null } }), NOW)).toBe(false);
    expect(isResponding(item("a", { myPermissions: { view: "RECORD", contactViewUntil: at } }), NOW - 1)).toBe(false);
    expect(isResponding(item("a", { status: "NOTIFYING_1ST", myPermissions: { view: "RESPONSE", contactViewUntil: at } }), NOW - 1)).toBe(false);
  });

  it("같은 사건이 두 번 오면 한 번만 남기고 나중 것을 쓴다", () => {
    const deduped = dedupeById([item("a", { isTest: false }), item("b"), item("a", { isTest: true })]);
    expect(deduped.map((i) => i.id)).toEqual(["a", "b"]);
    expect(deduped[0]!.isTest).toBe(true);
  });

  it("결과 분류는 끝난 사건만, 조치가 없으면 '조치 전'이다", () => {
    expect(outcomeText(item("a", { status: "NOTIFYING_1ST", outcome: "REAL_FALL" }))).toBeNull();
    expect(outcomeText(item("a", { outcome: "FALSE_ALARM" }))).toBe("오탐");
    expect(outcomeText(item("a"))).toBe("분류 전");
    expect(actionText(item("a"))).toBe("조치 전");
  });

  it("카메라가 없는 사건의 카메라 글자는 비어 있다(줄이 ' · -'를 그리지 않음, 이슈 1052)", () => {
    expect(cameraText({ cameras: [] })).toBe("");
  });
});

describe("사건 목록 거르기", () => {
  it("한국 시간 기준 날짜로 기간의 시작을 정한다", () => {
    expect(toKstIso(NOW)).toBe("2026-12-08T14:00:00+09:00");
    expect(periodFrom("TODAY", NOW)).toBe("2026-12-08T00:00:00+09:00");
    expect(periodFrom("WEEK", NOW)).toBe("2026-12-02T00:00:00+09:00");
    expect(periodFrom("MONTH", NOW)).toBe("2026-11-09T00:00:00+09:00");
    expect(periodFrom("ALL", NOW)).toBeUndefined();
    // UTC로는 아직 전날인 한국 새벽(00:30 KST = 15:30 UTC 전날)도 한국 날짜로 센다
    expect(periodFrom("TODAY", Date.parse("2026-12-07T15:30:00Z"))).toBe("2026-12-08T00:00:00+09:00");
  });

  it("선택을 쿼리로 바꾸고, 전체는 보내지 않는다", () => {
    expect(toListQuery(DEFAULT_FILTERS, NOW)).toEqual({});
    const query = toListQuery({ status: "ACTIVE", type: "HELP_REQUEST", period: "TODAY", recipientId: "r1" }, NOW);
    expect(query).toMatchObject({ type: "HELP_REQUEST", from: "2026-12-08T00:00:00+09:00", recipientId: "r1" });
    expect(query.status).toEqual(["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"]);
    expect(toListQuery({ ...DEFAULT_FILTERS, status: "DISMISSED" }, NOW).status).toEqual(["DISMISSED"]);
  });

  it("거르기 개수는 전체가 아닌 것만 센다", () => {
    expect(activeFilterCount(DEFAULT_FILTERS)).toBe(0);
    expect(activeFilterCount({ status: "RESOLVED", type: "ALL", period: "WEEK", recipientId: null })).toBe(2);
  });
});

describe("줄의 상태 글자(이슈 392)", () => {
  it("ESCALATED_119 + 접수 미확인이면 상태 글자와 배지가 모두 '119 접수 확인 필요'", () => {
    const row = item("a", { status: "ESCALATED_119", emergencyCall: { trigger: "NO_RESPONSE", isAccepted: false } });
    expect(statusText(row)).toBe("119 접수 확인 필요");
    expect(emergencyCallBadge(row)).toBe("119 접수 확인 필요");
  });

  it("ESCALATED_119 + 접수 확인이면 상태 글자와 배지가 모두 '119 신고됨'", () => {
    const row = item("b", { status: "ESCALATED_119", emergencyCall: { trigger: "NO_RESPONSE", isAccepted: true } });
    expect(statusText(row)).toBe("119 신고됨");
    expect(emergencyCallBadge(row)).toBe("119 신고됨");
  });

  it("ESCALATED_119 + 접수 기록 없음(null)이면 '119 신고됨'이고 배지는 없다", () => {
    const row = item("c", { status: "ESCALATED_119", emergencyCall: null });
    expect(statusText(row)).toBe("119 신고됨");
    expect(emergencyCallBadge(row)).toBeNull();
  });

  it("ESCALATED_119 + 접수 기록 없음 + 다음 동작 HELP_GRACE(도움 요청 취소 유예)면 '119 신고 대기'이고 사건 화면과 같다 (이슈 170)", () => {
    const row = item("h", { type: "HELP_REQUEST", status: "ESCALATED_119", emergencyCall: null, chain: { step: null, timer: "HELP_GRACE", dueAt: new Date(NOW + 5000).toISOString() } });
    expect(statusText(row)).toBe("119 신고 대기");
    expect(emergencyCallBadge(row)).toBeNull();
    const detail = { status: "ESCALATED_119", chain: row.chain, emergencyCall: null } as unknown as Parameters<typeof stepLabel>[0];
    expect(statusText(row)).toBe(stepLabel(detail));
  });

  it("ESCALATED_119가 아닌 상태는 접수 여부와 상관없이 지금 글자 그대로", () => {
    const statuses = ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "RESOLVED", "DISMISSED"] as const;
    for (const status of statuses) {
      for (const emergencyCall of [null, { trigger: "NO_RESPONSE" as const, isAccepted: false }, { trigger: "MANUAL" as const, isAccepted: true }]) {
        expect(statusText(item("d", { status, emergencyCall }))).toBe(STATUS_LABEL[status]);
      }
    }
    expect(STATUS_LABEL).toMatchObject({ NOTIFYING_1ST: "1차 알림 중", NOTIFYING_2ND: "2차 알림 중", RECOVERY_PENDING: "회복 확인 대기", RESOLVED: "조치 완료", DISMISSED: "오탐 종료", ESCALATED_119: "119 신고됨" });
  });

  it("상태 글자도 사건 화면(ST-020) 단계 배지와 같은 글자다(접수 기록이 있을 때)", () => {
    for (const isAccepted of [true, false, null]) {
      const emergencyCall = isAccepted === null ? null : { trigger: "NO_RESPONSE" as const, isAccepted };
      const detail = { status: "ESCALATED_119", chain: { step: 2 }, emergencyCall } as unknown as Parameters<typeof stepLabel>[0];
      expect(statusText(item("e", { status: "ESCALATED_119", emergencyCall }))).toBe(stepLabel(detail));
    }
  });
});

describe("새 사건으로 이어져 끝난 사건(이슈 401, 부록 B 357번)", () => {
  const chained = item("n", { status: "RESOLVED", closeMethod: "NEW_INCIDENT" });

  it("상태 칸은 '새 사건으로 이어짐'이고 조치 칸은 비며 '조치 완료'·'조치 전'이 없다", () => {
    expect(statusText(chained)).toBe("새 사건으로 이어짐");
    expect(actionText(chained)).toBeNull();
    expect(`${statusText(chained)} ${actionText(chained) ?? ""}`).not.toMatch(/조치 완료|조치 전/);
  });

  it("결과 분류 칸은 지금 규칙 그대로다", () => {
    expect(outcomeText(chained)).toBe("분류 전");
    expect(outcomeText(item("n2", { status: "RESOLVED", closeMethod: "NEW_INCIDENT", outcome: "REAL_FALL" }))).toBe("실제 낙상");
  });

  it("다른 RESOLVED 줄과 끝나지 않은 줄은 지금 그대로다", () => {
    for (const closeMethod of [null, "VISIT", "PHONE", "SELF_CONFIRM"] as const) {
      expect(statusText(item("o", { status: "RESOLVED", closeMethod }))).toBe("조치 완료");
      expect(actionText(item("o", { closeMethod }))).toBe("조치 전");
    }
  });
});

describe("줄의 119 배지(부록 B 278번)", () => {
  it("접수 기록이 없으면 배지가 없고, 접수 확인이면 '119 신고됨', 아니면 '119 접수 확인 필요'", () => {
    expect(emergencyCallBadge(item("a", { emergencyCall: null }))).toBeNull();
    expect(emergencyCallBadge(item("b", { emergencyCall: { trigger: "NO_RESPONSE", isAccepted: true } }))).toBe("119 신고됨");
    expect(emergencyCallBadge(item("c", { emergencyCall: { trigger: "NO_RESPONSE", isAccepted: false } }))).toBe("119 접수 확인 필요");
    expect(emergencyCallBadge(item("d", { emergencyCall: { trigger: "MANUAL", isAccepted: false } }))).toBe("119 접수 확인 필요");
  });

  it("같은 사건이면 목록 배지와 사건 화면(ST-020) 단계 배지가 같은 글자다", () => {
    for (const isAccepted of [true, false]) {
      const emergencyCall = { trigger: "NO_RESPONSE" as const, isAccepted };
      const detail = { status: "RESOLVED", chain: { step: 1 }, emergencyCall } as unknown as Parameters<typeof stepLabel>[0];
      expect(emergencyCallBadge(item("e", { emergencyCall }))).toBe(stepLabel(detail));
    }
  });
});

describe("groupByDay: 지난 사건을 한국 시간 날짜별로 묶는다", () => {
  const NOW = Date.parse("2026-12-08T05:00:00Z"); // KST 12월 8일 14:00
  const item = (id: string, detectedAt: string) => ({ id, detectedAt }) as unknown as Parameters<typeof groupByDay>[0][number];
  it("오늘은 '오늘', 그 전은 '12월 7일', 해가 다르면 연도를 붙이고, 받은 순서와 날짜 순서를 지킨다", () => {
    const groups = groupByDay(
      [item("a", "2026-12-08T13:50:00+09:00"), item("b", "2026-12-08T00:10:00+09:00"), item("c", "2026-12-07T23:59:00+09:00"), item("d", "2025-12-30T10:00:00+09:00")],
      NOW,
    );
    expect(groups.map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ["오늘", ["a", "b"]],
      ["12월 7일", ["c"]],
      ["2025년 12월 30일", ["d"]],
    ]);
  });
  it("한국 시간 자정을 기준으로 가른다(UTC 날짜가 달라도 같은 날)", () => {
    const groups = groupByDay([item("a", "2026-12-07T15:30:00Z"), item("b", "2026-12-08T14:59:00Z")], NOW); // KST 12/8 00:30, 12/8 23:59
    expect(groups.map((g) => g.label)).toEqual(["오늘"]);
  });
  it("날짜를 읽을 수 없으면 '날짜 없음'에 둔다", () => {
    expect(groupByDay([item("a", "잘못된 값")], NOW).map((g) => g.label)).toEqual(["날짜 없음"]);
  });
});

describe("주소의 거르기 (SW-010 요약 줄에서 열 때, 이슈 161)", () => {
  it("status·type을 읽고 모르는 값은 전체로 둔다", () => {
    expect(filtersFromSearch(new URLSearchParams("status=ACTIVE&type=LYING_LONG"))).toEqual({ ...DEFAULT_FILTERS, status: "ACTIVE", type: "LYING_LONG" });
    expect(filtersFromSearch(new URLSearchParams("status=WHATEVER&type=x"))).toEqual(DEFAULT_FILTERS);
    expect(filtersFromSearch(new URLSearchParams(""))).toEqual(DEFAULT_FILTERS);
  });

  it("incidentListPath는 filtersFromSearch가 읽는 주소를 만든다", () => {
    const path = incidentListPath("/incidents", { status: "ACTIVE", type: "LYING_LONG" });
    expect(path).toBe("/incidents?status=ACTIVE&type=LYING_LONG");
    expect(filtersFromSearch(new URL(path, "http://x").searchParams)).toMatchObject({ status: "ACTIVE", type: "LYING_LONG" });
    expect(incidentListPath("/incidents", {})).toBe("/incidents");
  });
});
