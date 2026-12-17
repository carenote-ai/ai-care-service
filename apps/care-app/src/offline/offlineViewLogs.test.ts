import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client.js";
import { createOfflineViewLogQueue } from "./offlineViewLogs.js";
import { createMemorySecureStorage } from "./secureStorage.js";

const incidentId = "55555555-5555-4555-8555-555555555555";
const recipientId = "11111111-1111-4111-8111-111111111111";

function setup() {
  const storage = createMemorySecureStorage();
  let n = 0;
  const queue = createOfflineViewLogQueue({
    storage,
    now: () => new Date("2026-12-17T03:00:00.000Z"),
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  });
  return { storage, queue };
}

describe("서버 없이 본 기록 대기열", () => {
  it("본 기록을 ID와 본 시각만 담아 남긴다(이름·전화번호 없음)", async () => {
    const { storage, queue } = setup();
    await queue.add({ incidentId, recipientId });
    expect(await queue.count()).toBe(1);
    const raw = (await storage.get("offlineViewLogs")) ?? "";
    expect(JSON.parse(raw)).toEqual([{ eventId: "00000000-0000-4000-8000-000000000001", incidentId, recipientId, viewedAt: "2026-12-17T03:00:00.000Z" }]);
  });

  it("올리면 지운다", async () => {
    const { queue } = setup();
    await queue.add({ incidentId, recipientId });
    const send = vi.fn().mockResolvedValue({ eventId: "x", isDuplicate: false });
    await queue.flush(send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ incidentId, recipientId, eventId: "00000000-0000-4000-8000-000000000001" }));
    expect(await queue.count()).toBe(0);
  });

  it("연결이 안 되면 그 기록과 나머지를 남기고 멈춘다", async () => {
    const { queue } = setup();
    await queue.add({ incidentId, recipientId });
    await queue.add({ incidentId, recipientId });
    const send = vi.fn().mockRejectedValue(new TypeError("network"));
    await queue.flush(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await queue.count()).toBe(2);
  });

  it("서버가 받아 줄 수 없다고 답한 기록(403·404)은 버리고 다음 기록을 올린다", async () => {
    const { queue } = setup();
    await queue.add({ incidentId, recipientId });
    await queue.add({ incidentId, recipientId });
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("RECIPIENT_NOT_ASSIGNED", "x", 403, null, null))
      .mockResolvedValueOnce({ eventId: "y", isDuplicate: true });
    await queue.flush(send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await queue.count()).toBe(0);
  });

  it("앱이 낡아 거절한 403(CLIENT_VERSION_UNSUPPORTED)은 남겨 업데이트 뒤 올린다", async () => {
    const { queue } = setup();
    await queue.add({ incidentId, recipientId });
    await queue.flush(vi.fn().mockRejectedValue(new ApiError("CLIENT_VERSION_UNSUPPORTED", "x", 403, null, null)));
    expect(await queue.count()).toBe(1);
  });

  it("역할 거절(AUTH_ROLE_FORBIDDEN)과 없는 사건(404)은 버린다", async () => {
    const { queue } = setup();
    await queue.add({ incidentId, recipientId });
    await queue.add({ incidentId, recipientId });
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("AUTH_ROLE_FORBIDDEN", "x", 403, null, null))
      .mockRejectedValueOnce(new ApiError("NOT_FOUND", "x", 404, null, null));
    await queue.flush(send);
    expect(await queue.count()).toBe(0);
  });

  it("서버 오류(5xx)는 남겼다가 다시 올린다", async () => {
    const { queue } = setup();
    await queue.add({ incidentId, recipientId });
    await queue.flush(vi.fn().mockRejectedValue(new ApiError("INTERNAL", "x", 503, null, null)));
    expect(await queue.count()).toBe(1);
  });

  it("올리는 중에 새 기록이 들어와도 잃지 않는다", async () => {
    const { queue } = setup();
    await queue.add({ incidentId, recipientId });
    let release: () => void = () => undefined;
    const send = vi.fn().mockReturnValue(new Promise<void>((resolve) => (release = resolve)));
    const flushing = queue.flush(send);
    const adding = queue.add({ incidentId, recipientId });
    release();
    await Promise.all([flushing, adding]);
    expect(await queue.count()).toBe(1);
  });

  it("깨진 저장값은 없는 것으로 보고 새로 남긴다", async () => {
    const { storage, queue } = setup();
    await storage.set("offlineViewLogs", "{깨짐");
    await queue.add({ incidentId, recipientId });
    expect(await queue.count()).toBe(1);
  });
});
