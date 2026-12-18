// SW-051 폼 값과 요청 만들기(이슈 #485). 값은 모두 가상입니다.
import type { RecipientDetail } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { checkForm, emptyForm, formOf, hasExtraError, updateBodyOf, type RecipientForm } from "./form.js";
import { kstToday } from "./labels.js";

const detail: RecipientDetail = {
  id: "10000000-0000-4000-8000-000000000001",
  recipientCode: "RC-TEST01",
  name: "가상대상자",
  status: "ACTIVE",
  addressRegion: "가상시 가상동",
  careGroup: "GENERAL",
  agencyId: "40000000-0000-4000-8000-000000000001",
  serviceStartDate: "2026-12-01",
  addressCheckRequiredAt: null,
  birthDate: "1945-03-02",
  gender: "F",
  benefitType: "BASIC",
  isSpecializedSupport: false,
  phone: "010-0000-0001",
  sleepStart: "22:00",
  sleepEnd: "06:00",
  collectionConsentedAt: "2026-12-01T00:00:00+09:00",
  healthConsentedAt: null,
  liveVideoConsentedAt: null,
  isGuardianAlertEnabled: false,
  onlineDeviceCount: 1,
};

function filled(): RecipientForm {
  return {
    ...emptyForm(),
    name: "가상신규",
    birthDate: "1944-05-06",
    gender: "F",
    addressRegion: "가상시 가상동",
    addressDetail: "가상아파트 1동 1호",
    careGroup: "INTENSIVE",
    benefitType: "BASIC",
    serviceStartDate: "2026-12-18",
  };
}

describe("새 등록의 기본값 (이슈 957, 부록 B 356번)", () => {
  it("서비스 개시일은 오늘, 대상구분은 일반, 취침 시간대는 22:00~06:00이고 생년월일·수급여부·동의일은 비어 있다", () => {
    const form = emptyForm("2026-12-18");
    expect(form).toMatchObject({ serviceStartDate: "2026-12-18", careGroup: "GENERAL", sleepStart: "22:00", sleepEnd: "06:00" });
    expect(form).toMatchObject({ birthDate: "", benefitType: "", collectionConsentDate: "", healthConsentDate: "" });
  });

  it("오늘은 한국 날짜다(UTC 15시는 다음 날)", () => {
    expect(kstToday(new Date("2026-12-18T14:59:00Z"))).toBe("2026-12-18");
    expect(kstToday(new Date("2026-12-18T15:00:00Z"))).toBe("2026-12-19");
  });

  it("추가 정보 구역의 오류만 구역을 펼치게 짚는다", () => {
    expect(hasExtraError({ "emergencyContacts.0.name": "필수 항목입니다." })).toBe(true);
    expect(hasExtraError({ sleepStart: "형식을 확인해 주세요." })).toBe(true);
    expect(hasExtraError({ name: "필수 항목입니다.", addressDetail: "필수 항목입니다." })).toBe(false);
  });
});

describe("새 등록", () => {
  it("쓰기 전용 칸을 모두 입력받고, 상세 주소가 비면 필수 사유를 짚는다", () => {
    const result = checkForm({ ...filled(), addressDetail: "" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.addressDetail).toBe("필수 항목입니다.");
  });

  it("본문에 소속 기관이 없고 취침 시간대 기본값을 싣는다", () => {
    const result = checkForm(filled());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body).not.toHaveProperty("agencyId");
      expect(result.body).toMatchObject({ addressDetail: "가상아파트 1동 1호", sleepStart: "22:00", sleepEnd: "06:00", emergencyContacts: [] });
    }
  });
});

describe("수정", () => {
  it("불러온 값에는 쓰기 전용 칸이 비어 있고 새로 입력을 고르지 않은 상태다", () => {
    const form = formOf(detail);
    expect(form.addressDetail).toBe("");
    expect(form.replace).toEqual({ addressDetail: false, emergencyContacts: false, livingNotes: false, healthNotes: false });
    expect(form.collectionConsentDate).toBe("2026-12-01");
  });

  it("새로 입력을 고르지 않은 쓰기 전용 칸은 비어 있어도 검사를 통과하고 보내지 않는다", () => {
    const original = formOf(detail);
    const next = { ...original, name: "가상바뀜" };
    const result = checkForm(next);
    expect(result.ok).toBe(true);
    if (result.ok) expect(updateBodyOf(original, next, result.body)).toEqual({ name: "가상바뀜" });
  });

  it("새로 입력을 고르고 채운 칸만 보내고, 비워 둔 칸은 보내지 않는다(그대로 둠)", () => {
    const original = formOf(detail);
    const next: RecipientForm = {
      ...original,
      emergencyContacts: [],
      healthNotes: "",
      livingNotes: "가상 생활환경",
      replace: { ...original.replace, emergencyContacts: true, healthNotes: true, livingNotes: true },
    };
    const result = checkForm(next);
    expect(result.ok).toBe(true);
    if (result.ok) expect(updateBodyOf(original, next, result.body)).toEqual({ livingNotes: "가상 생활환경" });
  });

  it("보호자 공유 알림은 수정 본문에 싣지 않는다(관리자만 바꿈)", () => {
    const original = formOf({ ...detail, isGuardianAlertEnabled: true });
    const next = { ...original, name: "가상바뀜" };
    const result = checkForm(next);
    expect(result.ok).toBe(true);
    if (result.ok) expect(updateBodyOf(original, next, result.body)).toEqual({ name: "가상바뀜" });
  });

  it("새로 입력을 고른 상세 주소가 비면 필수 사유를 짚는다", () => {
    const original = formOf(detail);
    const result = checkForm({ ...original, replace: { ...original.replace, addressDetail: true } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.addressDetail).toBe("필수 항목입니다.");
  });

  it("바뀐 것이 없으면 null", () => {
    const original = formOf(detail);
    const result = checkForm(original);
    expect(result.ok).toBe(true);
    if (result.ok) expect(updateBodyOf(original, original, result.body)).toBeNull();
  });
});
