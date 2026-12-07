import { describe, expect, it } from "vitest";
import type { IncidentListItem } from "../../api/index.js";
import { DEFAULT_FILTERS, activeFilterCount, periodFrom, toKstIso, toListQuery } from "./filters.js";
import { actionText, dedupeById, groupIncidents, isResponding, outcomeText } from "./view.js";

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
