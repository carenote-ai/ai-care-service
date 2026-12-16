import { describe, expect, it } from "vitest";
import { VisitLogDetail } from "./api.js";
import {
  VISIT_LOG_ADMIN_FIELD_NAMES,
  VISIT_LOG_ADMIN_HIDDEN_FIELD_NAMES,
  VisitLogAdminDetail,
  VisitLogAdminFields,
  VisitLogListItem,
  VisitLogListQuery,
} from "./list.js";

const ID = "00000000-0000-4000-8000-000000000001";
const RID = "00000000-0000-4000-8000-000000000002";
const at = "2026-12-01T10:40:00+09:00";

const record = {
  kind: "RECORD",
  visitLogId: ID,
  recipient: { id: RID, name: "가명 어르신" },
  status: "CONFIRMED",
  source: "FORM",
  documentId: null,
  visitDate: "2026-12-01",
  startTime: "10:05",
  endTime: "10:40",
  serviceType: "VISIT",
  summary: { health: "GOOD", mealStatus: "CONFIRMED", medication: "TAKEN", emotion: "STABLE" },
  isMine: true,
  confirmedAt: at,
  createdAt: at,
};
const documentItem = { kind: "DOCUMENT", documentId: ID, recipient: { id: RID, name: "가명 어르신" }, status: "FAILED", failReason: "글자를 읽지 못했습니다.", createdAt: at };

describe("VisitLogListQuery", () => {
  it("보내지 않으면 limit 20, 나머지는 없음", () => {
    expect(VisitLogListQuery.parse({})).toEqual({ limit: 20 });
  });
  it("상태·입력 경로·대상자·기간을 받는다", () => {
    const parsed = VisitLogListQuery.parse({ status: "CANCELLED", source: "PDF", recipientId: RID, from: "2026-12-01", to: "2026-12-07" });
    expect(parsed).toMatchObject({ status: "CANCELLED", source: "PDF", recipientId: RID, from: "2026-12-01", to: "2026-12-07" });
  });
  it("시작일이 종료일보다 늦으면 거절한다", () => {
    expect(VisitLogListQuery.safeParse({ from: "2026-12-08", to: "2026-12-07" }).success).toBe(false);
  });
  it("모르는 상태·경로는 거절한다", () => {
    expect(VisitLogListQuery.safeParse({ status: "DONE" }).success).toBe(false);
    expect(VisitLogListQuery.safeParse({ source: "SMS" }).success).toBe(false);
  });
});

describe("VisitLogListItem", () => {
  it("기록 줄과 문서 줄을 종류로 가른다", () => {
    expect(VisitLogListItem.parse(record).kind).toBe("RECORD");
    expect(VisitLogListItem.parse(documentItem).kind).toBe("DOCUMENT");
  });
  it("메모·수치 칸은 줄에 없다", () => {
    const keys = Object.keys(VisitLogListItem.parse(record));
    for (const name of VISIT_LOG_ADMIN_HIDDEN_FIELD_NAMES) expect(keys).not.toContain(name);
    expect(Object.keys(record.summary)).not.toContain("memo");
  });
  it("종류가 없거나 모르는 값이면 거절한다", () => {
    expect(VisitLogListItem.safeParse({ ...record, kind: "OTHER" }).success).toBe(false);
    expect(VisitLogListItem.safeParse({ ...record, kind: undefined }).success).toBe(false);
  });
});

describe("관리자 허용 목록", () => {
  it("허용 목록과 가린 목록이 겹치지 않고, 둘을 합치면 기록 상세의 칸과 같다", () => {
    const all = Object.keys(VisitLogDetail.shape.fields.shape).sort();
    expect([...VISIT_LOG_ADMIN_FIELD_NAMES, ...VISIT_LOG_ADMIN_HIDDEN_FIELD_NAMES].sort()).toEqual(all);
  });
  it("관리자 칸 형식에는 메모·체온·혈압이 없다", () => {
    const keys = Object.keys(VisitLogAdminFields.shape);
    for (const name of VISIT_LOG_ADMIN_HIDDEN_FIELD_NAMES) expect(keys).not.toContain(name);
  });
  it("관리자 상세는 isMasked가 참이고 수정 권한 칸이 없다", () => {
    const shape = Object.keys(VisitLogAdminDetail.shape);
    expect(shape).toContain("isMasked");
    expect(shape).not.toContain("myPermissions");
  });
});
