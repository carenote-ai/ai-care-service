// `AD-041` 폼 값 ↔ 요청 변환(이슈 #91).
import { describe, expect, it } from "vitest";
import { recipientDetail } from "../../testing/fake/recipients";
import { missingActivationConditions } from "./activation";
import { checkForm, emptyForm, formOf, updateBodyOf } from "./form";
import { fieldReasonText, kstDateOf } from "./labels";
import { summaryOf } from "./summary";

describe("kstDateOf", () => {
  it("UTC로 온 시각도 한국 날짜로 읽는다", () => {
    expect(kstDateOf("2026-12-08T15:30:00Z")).toBe("2026-12-09");
    expect(kstDateOf("2026-12-09T00:00:00+09:00")).toBe("2026-12-09");
    expect(kstDateOf(null)).toBe("");
  });
});

describe("checkForm", () => {
  it("빈 폼은 필수 칸마다 사유를 돌려준다", () => {
    const result = checkForm(emptyForm());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors).sort()).toEqual(
      ["addressDetail", "addressRegion", "agencyId", "benefitType", "birthDate", "careGroup", "gender", "name", "serviceStartDate"].sort(),
    );
  });

  it("영상 열람에 동의했는데 동의일이 없으면 그 칸을 짚는다", () => {
    const form = { ...formOf(recipientDetail()), isLiveVideoConsented: true, liveVideoConsentDate: "" };
    const result = checkForm(form);
    expect(result.ok ? null : result.errors.liveVideoConsentedAt).toBe("동의했으면 동의일을 입력해 주세요.");
  });
});

describe("updateBodyOf", () => {
  it("바꾼 필드만 담는다. 주소를 안 고치면 주소 필드를 보내지 않는다(주소 확인 표시가 지워지지 않게)", () => {
    const original = formOf(recipientDetail());
    const next = checkForm({ ...original, healthNotes: "" });
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(updateBodyOf(original, next.body)).toEqual({ healthNotes: null });
  });

  it("공유 알림은 싣지 않는다. 불러온 값이 옛 자료라 모든 필드를 보낼 때도 같다 (이슈 478, 공유 알림은 보호자 탭에서만)", () => {
    const original = formOf(recipientDetail({ isGuardianAlertEnabled: true }));
    expect(original).not.toHaveProperty("isGuardianAlertEnabled");
    const next = checkForm({ ...original, name: "가상대상자01-고침" });
    if (!next.ok) throw new Error("검사 실패");
    expect(updateBodyOf(original, next.body)).toEqual({ name: "가상대상자01-고침" });
    const stale = { ...original, sleepStart: "" };
    const all = updateBodyOf(stale, next.body);
    expect(all).toHaveProperty("name");
    expect(all).not.toHaveProperty("isGuardianAlertEnabled");
  });

  it("바뀐 것이 없으면 null", () => {
    const original = formOf(recipientDetail());
    const next = checkForm(original);
    expect(next.ok && updateBodyOf(original, next.body)).toBeNull();
  });
});

describe("missingActivationConditions", () => {
  const worker = { userId: "u1", role: "CARE_WORKER" as const, isAlertReachable: true };
  const social = { userId: "u2", role: "SOCIAL_WORKER" as const, isAlertReachable: true };

  it("조건이 다 맞으면 빈 목록", () => {
    expect(missingActivationConditions(recipientDetail(), [{ ...worker, alertPriority: 1 }, { ...social, alertPriority: 2 }])).toEqual([]);
  });

  it("2차가 수신 불가면 수신 가능 조건만 빠진다", () => {
    expect(missingActivationConditions(recipientDetail(), [{ ...worker, alertPriority: 1 }, { ...social, alertPriority: 2, isAlertReachable: false }])).toEqual([
      "PRIORITY_REACHABLE",
    ]);
  });
});

describe("summaryOf (AD-042 화면 상태)", () => {
  it("상세 주소·전화번호·비상연락망·생활환경·기저질환·수급여부를 남기지 않는다", () => {
    const summary = summaryOf(recipientDetail()) as Record<string, unknown>;
    for (const key of ["addressDetail", "phone", "emergencyContacts", "livingNotes", "healthNotes", "benefitType", "addressCheckRequiredAt"]) {
      expect(key in summary, key).toBe(false);
    }
    expect(summary.name).toBe("가상대상자01");
    expect(JSON.stringify(summary)).not.toMatch(/가상아파트|010-0000|가상가족|가상 기저질환|가상 생활환경/);
  });
});

describe("fieldReasonText", () => {
  it("withdrawal_not_supported는 칸이 비어 있어도 그 사유를 보인다", () => {
    expect(fieldReasonText("withdrawal_not_supported", true)).toContain("동의 철회는 아직 지원하지 않습니다");
    expect(fieldReasonText("too_small", true)).toBe("필수 항목입니다.");
  });
});
