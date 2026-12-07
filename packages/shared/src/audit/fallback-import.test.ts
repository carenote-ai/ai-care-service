import { describe, expect, it } from "vitest";
import { importFallbackLines } from "./fallback-import.js";
import { withEmergencyAudit } from "./fallback.js";
import { createAuditLog } from "./log.js";
import { collectLogger, MemoryAuditStore, uuid } from "./test-helpers.js";

const importedAt = new Date("2026-12-09T00:00:00.000Z");

async function makeFallbackLines(count: number) {
  const writer = new MemoryAuditStore();
  writer.failing = true;
  const log = collectLogger();
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) {
    await withEmergencyAudit({
      audit: createAuditLog({ store: writer }),
      logger: log.logger,
      entry: { action: "INCIDENT_PHONE_VIEWED", actor: { type: "USER", id: uuid() }, targetId: uuid() },
      timeoutMs: 30,
      authorize: () => undefined,
      run: () => "값",
      now: () => new Date(`2026-12-07T01:0${i}:00.000Z`),
    });
  }
  lines.push(...log.lines);
  return lines;
}

function setup() {
  const store = new MemoryAuditStore();
  const audit = createAuditLog({ store, now: () => importedAt });
  return { store, audit };
}

describe("importFallbackLines (비상 기록 옮기기)", () => {
  it("비상 기록을 감사 로그로 옮긴다: 본 시각은 그대로, 늦게 기록됨과 옮긴 시각은 detail에", async () => {
    const lines = await makeFallbackLines(2);
    const { audit, store } = setup();
    const summary = await importFallbackLines(["서버 시작", ...lines, JSON.stringify({ msg: "다른 로그" })], audit);
    expect(summary).toEqual({ fallbackLines: 2, inserted: 2, duplicates: 0, invalid: [] });
    expect(store.rows).toHaveLength(2);
    expect(store.rows[0]).toMatchObject({
      action: "INCIDENT_PHONE_VIEWED",
      targetType: "INCIDENT",
      result: "SUCCESS",
      occurredAt: new Date("2026-12-07T01:00:00.000Z"),
      detail: { lateRecorded: true, lateRecordedAt: importedAt.toISOString() },
    });
    expect(store.rows[1]?.occurredAt).toEqual(new Date("2026-12-07T01:01:00.000Z"));
  });

  it("같은 비상 기록을 두 번 옮겨도 감사 로그는 1줄이다", async () => {
    const lines = await makeFallbackLines(1);
    const { audit, store } = setup();
    expect((await importFallbackLines(lines, audit)).inserted).toBe(1);
    const second = await importFallbackLines(lines, audit);
    expect(second).toMatchObject({ inserted: 0, duplicates: 1 });
    expect(store.rows).toHaveLength(1);
  });

  it("같은 파일 안에 같은 줄이 두 번 있어도 1줄이다", async () => {
    const lines = await makeFallbackLines(1);
    const { audit, store } = setup();
    const summary = await importFallbackLines([...lines, ...lines], audit);
    expect(summary).toMatchObject({ fallbackLines: 2, inserted: 1, duplicates: 1 });
    expect(store.rows).toHaveLength(1);
  });

  it("저장이 늦게나마 된 기록은 옮길 때 중복으로 건너뛴다 (시간 초과 뒤 저장이 끝난 경우)", async () => {
    const store = new MemoryAuditStore();
    const audit = createAuditLog({ store });
    const log = collectLogger();
    store.hanging = true;
    await withEmergencyAudit({
      audit,
      logger: log.logger,
      entry: { action: "INCIDENT_LIVE_VIEWED", actor: { type: "USER", id: uuid() }, targetId: uuid() },
      timeoutMs: 30,
      authorize: () => undefined,
      run: () => "값",
    });
    store.releaseHung(); // 처음 저장이 뒤늦게 끝남
    await new Promise((r) => setTimeout(r, 5));
    expect(store.rows).toHaveLength(1);
    const summary = await importFallbackLines(log.lines, audit);
    expect(summary).toMatchObject({ inserted: 0, duplicates: 1 });
    expect(store.rows).toHaveLength(1);
  });

  it("형식이 틀린 줄은 줄 번호와 칸만 알리고 나머지는 옮긴다", async () => {
    const [good] = await makeFallbackLines(1);
    const bad = JSON.stringify({ msg: "AUDIT_FALLBACK", eventId: "x" });
    const { audit, store } = setup();
    const summary = await importFallbackLines(["시작", bad, good ?? ""], audit);
    expect(summary.inserted).toBe(1);
    expect(summary.invalid).toHaveLength(1);
    expect(summary.invalid[0]?.line).toBe(2);
    expect(store.rows).toHaveLength(1);
  });

  it("옮길 것이 없으면 아무것도 저장하지 않는다", async () => {
    const { audit, store } = setup();
    expect(await importFallbackLines([], audit)).toEqual({ fallbackLines: 0, inserted: 0, duplicates: 0, invalid: [] });
    expect(store.rows).toHaveLength(0);
  });
});
