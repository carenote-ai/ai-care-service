import { DailyReportContent, IncidentReportContent } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { toAgencyDailyCopy, toAgencyIncidentCopy, toGuardianDailyCopy, toGuardianIncidentCopy } from "./delivery-copy.js";
import { GUARDIAN_FALLBACK_TEXT, buildGuardianInput } from "./prompt.js";

/** 기저질환 메모에만 있는 단어. 보호자용 어디에도 나오면 안 됩니다. */
const SECRET_WORD = "가상당뇨합병증";
/** 원본에 새로 생긴 필드의 값. */
const NEW_FIELD = "새필드값";
const DETAIL_ADDRESS = "가상아파트 101동 202호";
const ID = "11111111-1111-4111-8111-111111111111";

const subject = { date: "2026-12-06", recipientName: "가상대상자" };
const agency = { name: "가상기관", phone: "02-000-0000" };
const review = { approvedByName: "가상승인자", approvedAt: "2026-12-07T09:00:00+09:00" };

const posture = { standing: 10, sitting: 20, lying: 30, absent: 40, extra: NEW_FIELD };

const daily = DailyReportContent.parse({
  header: { who: "가상대상자, 담당 가상지원사", when: "2026-12-06, 가동률 96%", where: ["거실"], what: SECRET_WORD, how: "방문", why: SECRET_WORD, extra: NEW_FIELD },
  summaryLine: { text: `${SECRET_WORD} 관찰`, source: "AI" },
  overallStatus: { activity: "NO_RECORD", health: "CAUTION", meal: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "CRISIS_MENTION", extra: NEW_FIELD },
  activity: {
    postureMinutes: posture,
    byCamera: [{ deviceId: ID, label: "거실", activeMinutes: 5, uptimePct: 73, detectableMinutes: 900 }],
    hourly: [{ hour: 9, activityIndex: 1, extra: NEW_FIELD }],
    baseline: null,
  },
  visitLogs: [
    { visitLogId: ID, serviceName: "안전지원-안부확인-방문 안부확인", startTime: "09:00", endTime: "09:30", durationMin: 30, workSummary: { text: SECRET_WORD, source: "INPUT" }, extra: NEW_FIELD },
  ],
  anomalies: [{ code: "HEALTH_ABNORMAL", at: "09:00", refType: "VISIT_LOG", refId: ID, text: SECRET_WORD }],
  incidents: [
    { incidentId: ID, displayNo: "FALL-20261206-0001", type: "FALL", outcome: "FALSE_ALARM", reportId: null, detectedAt: "2026-12-06T14:57:00+09:00", status: "DISMISSED", handling: "FALSE_ALARM", extra: NEW_FIELD },
  ],
  recommendations: [{ text: SECRET_WORD, basis: [ID] }],
  guardian: { summaryLine: "오늘은 평소처럼 지내셨습니다.", recommendations: ["안부 전화를 해 주세요."], extra: NEW_FIELD },
  extra: NEW_FIELD,
});

const incident = IncidentReportContent.parse({
  summary: { text: "담당자용 요약" },
  agency: { name: "가상기관" },
  recipient: { name: "가상대상자", birthDate: "1940-01-01", addressRegion: "가상시 가상동", addressDetail: DETAIL_ADDRESS, healthNotes: SECRET_WORD },
  environment: { notes: SECRET_WORD },
  accident: {
    accidentTypes: ["기타(낙상 의심)"],
    place: "거실",
    occurredAt: "2026-12-06T14:57:00+09:00",
    cause: SECRET_WORD,
    foundAt: "2026-12-06T14:57:00+09:00",
    foundBy: "시스템 자동 감지",
    timeline: [],
    actions: [{ memo: SECRET_WORD }],
    plan: { text: SECRET_WORD, source: "AI" },
    hospital: SECRET_WORD,
    guardianContactResult: SECRET_WORD,
    addressDetail: DETAIL_ADDRESS,
  },
  evidence: { score: 87 },
  judgement: { memo: SECRET_WORD },
  result: {},
  guardian: { summaryLine: "거실에서 낙상이 의심되어 확인했습니다.", planSummary: "며칠 더 살펴봅니다.", extra: NEW_FIELD },
  extra: NEW_FIELD,
});

describe("일일 리포트 보호자용 전달본", () => {
  const { copy, omitted } = toGuardianDailyCopy(daily, subject, agency);
  const json = JSON.stringify(copy);

  it("허용 목록의 값만 담는다", () => {
    expect(copy).toEqual({
      date: "2026-12-06",
      recipientName: "가상대상자",
      summaryLine: "오늘은 평소처럼 지내셨습니다.",
      overallStatus: { activity: "NO_RECORD", health: "CAUTION", meal: "CONFIRMED", medication: "TAKEN", emotion: "NEEDS_CHECK" },
      activity: { postureMinutes: { standing: 10, sitting: 20, lying: 30, absent: 40 }, hourly: [{ hour: 9, activityIndex: 1 }] },
      visitLogs: [{ serviceName: "안전지원-안부확인-방문 안부확인", startTime: "09:00", endTime: "09:30" }],
      incidents: [{ type: "FALL", detectedAt: "2026-12-06T14:57:00+09:00", handling: "FALSE_ALARM" }],
      recommendations: ["안부 전화를 해 주세요."],
      agency,
    });
  });

  it("기저질환 메모의 단어, 새 필드, 사건 번호, 가동률이 나오지 않는다", () => {
    for (const forbidden of [SECRET_WORD, NEW_FIELD, "FALL-20261206-0001", "uptimePct", "CRISIS_MENTION", "가동률", "가상지원사"]) {
      expect(json).not.toContain(forbidden);
    }
  });

  it("뺀 항목 이름을 돌려준다", () => {
    expect(omitted).toEqual(expect.arrayContaining(["이상 징후", "안부확인 업무내용(생활지원사 메모)", "정서 상세(위기 언급)", "카메라별 활동 시간·가동률"]));
  });

  it("활동 요약 묶음이 없는 날(postureMinutes null)은 보호자 사본에 네 값 0을 싣고 AI 입력은 활동 없음이다 (부록 B 358번)", () => {
    const noBatch = { ...daily, activity: { ...daily.activity, postureMinutes: null } };
    expect(toGuardianDailyCopy(noBatch, subject, agency).copy.activity.postureMinutes).toEqual({ standing: 0, sitting: 0, lying: 0, absent: 0 });
    expect(buildGuardianInput(noBatch, []).activityMinutes).toBeNull();
  });

  it("보호자용 문장이 없으면 고정 문구를 쓴다", () => {
    const empty = { ...daily, guardian: { summaryLine: "", recommendations: [] } };
    expect(toGuardianDailyCopy(empty, subject, agency).copy.summaryLine).toBe(GUARDIAN_FALLBACK_TEXT);
  });
});

describe("일일 리포트 기관용 전달본", () => {
  const copy = toAgencyDailyCopy(daily, review);

  it("구성 0~7과 승인자·승인 시각만 담는다", () => {
    expect(Object.keys(copy).sort()).toEqual(["activity", "anomalies", "header", "incidents", "overallStatus", "recommendations", "review", "summaryLine", "visitLogs"]);
    expect(copy.review).toEqual(review);
    expect(JSON.stringify(copy)).not.toContain(NEW_FIELD);
  });
});

describe("사건 보고서 전달본", () => {
  it("보호자용은 F-RPT-03 표의 보호자용 열만 담는다", () => {
    const { copy, omitted } = toGuardianIncidentCopy(incident, agency, "ON_SITE");
    expect(copy).toEqual({
      summaryLine: "거실에서 낙상이 의심되어 확인했습니다.",
      agency,
      recipientName: "가상대상자",
      detectedAt: "2026-12-06T14:57:00+09:00",
      place: "거실",
      handling: "ON_SITE",
      planSummary: "며칠 더 살펴봅니다.",
    });
    const json = JSON.stringify(copy);
    for (const forbidden of [SECRET_WORD, NEW_FIELD, DETAIL_ADDRESS, "1940-01-01", "가상동"]) {
      expect(json).not.toContain(forbidden);
    }
    expect(omitted).toContain("감지 근거");
  });

  it("기관용에 상세 주소, 보호자용 문장, 새 필드가 없다", () => {
    const copy = toAgencyIncidentCopy(incident);
    const json = JSON.stringify(copy);
    expect(json).not.toContain(DETAIL_ADDRESS);
    expect(json).not.toContain(NEW_FIELD);
    expect(copy).not.toHaveProperty("guardian");
    expect(copy.recipient).toEqual({ name: "가상대상자", birthDate: "1940-01-01", addressRegion: "가상시 가상동" });
  });
});
