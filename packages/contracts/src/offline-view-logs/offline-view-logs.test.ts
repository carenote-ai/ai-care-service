import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ClientVersionUnsupportedDetails } from "../errors/index.js";
import { RecipientListQuery, RecipientOfflineCacheItem } from "../recipients/index.js";
import { OfflineViewLogRequest, OfflineViewLogResponse } from "./index.js";

const at = "2026-12-17T09:00:00+09:00";

describe("OfflineViewLogRequest (POST /offline-view-logs)", () => {
  const body = { eventId: randomUUID(), incidentId: randomUUID(), recipientId: randomUUID(), viewedAt: at };

  it("eventId·incidentId·recipientId·viewedAt을 받는다", () => {
    expect(OfflineViewLogRequest.parse(body)).toEqual(body);
  });
  it("필드가 빠졌거나 UUID·시각 형식이 아니거나 모르는 키가 있으면 거부한다", () => {
    for (const key of Object.keys(body)) {
      expect(OfflineViewLogRequest.safeParse({ ...body, [key]: undefined }).success).toBe(false);
    }
    expect(OfflineViewLogRequest.safeParse({ ...body, eventId: "abc" }).success).toBe(false);
    expect(OfflineViewLogRequest.safeParse({ ...body, viewedAt: "2026-12-17 09:00:00" }).success).toBe(false);
    expect(OfflineViewLogRequest.safeParse({ ...body, phone: "010-0000-0000" }).success).toBe(false);
  });
  it("응답은 eventId와 isDuplicate만 준다", () => {
    expect(OfflineViewLogResponse.parse({ eventId: body.eventId, isDuplicate: false })).toEqual({ eventId: body.eventId, isDuplicate: false });
    expect(OfflineViewLogResponse.safeParse({ eventId: body.eventId }).success).toBe(false);
  });
});

describe("GET /recipients?view=offline-cache", () => {
  it("쿼리 view가 offline-cache를 받는다", () => {
    expect(RecipientListQuery.parse({ view: "offline-cache" }).view).toBe("offline-cache");
  });
  it("한 줄은 id·번호·이름·전화번호뿐이다(주소·건강정보 키는 거부)", () => {
    const item = { id: randomUUID(), recipientCode: "RC-AB23CD", name: "홍길동", phone: null };
    expect(RecipientOfflineCacheItem.parse(item)).toEqual(item);
    expect(RecipientOfflineCacheItem.safeParse({ ...item, addressRegion: "서울" }).success).toBe(false);
    expect(RecipientOfflineCacheItem.safeParse({ ...item, birthDate: "1950-01-01" }).success).toBe(false);
  });
});

describe("CLIENT_VERSION_UNSUPPORTED details", () => {
  it("지금 버전과 필요한 버전을 싣고, 보안 차단일 때만 reason을 싣는다", () => {
    expect(ClientVersionUnsupportedDetails.parse({ currentVersion: "1.9.0", requiredVersion: "1.10.0", reason: null }).reason).toBeNull();
    expect(ClientVersionUnsupportedDetails.parse({ currentVersion: "1.0.0", requiredVersion: "1.1.0", reason: "SECURITY_BLOCKED" }).reason).toBe("SECURITY_BLOCKED");
    expect(ClientVersionUnsupportedDetails.safeParse({ currentVersion: "1.9", requiredVersion: "1.10.0", reason: null }).success).toBe(false);
  });
});
