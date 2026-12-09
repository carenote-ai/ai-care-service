// `AD-041` 대상자 등록·수정 폼의 값과 요청 만들기(명세 02 F-RCP-02 표, `RecipientCreateRequest`·`RecipientUpdateRequest`).
// 화면은 입력칸 값(문자열)을 들고 있다가, 저장할 때 계약 스키마로 검사해 필드별 사유를 보입니다(이슈 #91 완료 조건 1).
import {
  RecipientCreateRequest,
  type BenefitType,
  type CareGroup,
  type RecipientAdminDetail,
  type RecipientUpdateRequest,
  type ValidationFailedDetails,
} from "@ai-care/contracts";
import { fieldReasonText, kstDateOf, kstMidnight } from "./labels.js";

export interface ContactForm {
  name: string;
  relationship: string;
  phone: string;
}

export interface RecipientForm {
  name: string;
  birthDate: string;
  gender: string;
  addressRegion: string;
  addressDetail: string;
  phone: string;
  agencyId: string;
  careGroup: CareGroup | "";
  benefitType: BenefitType | "";
  isSpecializedSupport: boolean;
  serviceStartDate: string;
  emergencyContacts: ContactForm[];
  livingNotes: string;
  healthNotes: string;
  sleepStart: string;
  sleepEnd: string;
  /** 날짜 `YYYY-MM-DD`. 비우면 미동의 */
  collectionConsentDate: string;
  healthConsentDate: string;
  isLiveVideoConsented: boolean;
  liveVideoConsentDate: string;
  isGuardianAlertEnabled: boolean;
}

/**
 * 평소 취침 시간대의 기본값 22:00~06:00(한국 시간). 명세 02 F-RCP-02 표 `[팀장 결정 12/3]`(확인 14)이고,
 * 계약(`RecipientCreateRequest` 주석)이 "화면이 채워 보내고 서버는 기본값을 두지 않는다"로 정했습니다. 설정 키는 없습니다.
 */
export const DEFAULT_SLEEP = { start: "22:00", end: "06:00" } as const;

export function emptyForm(agencyId = ""): RecipientForm {
  return {
    name: "",
    birthDate: "",
    gender: "",
    addressRegion: "",
    addressDetail: "",
    phone: "",
    agencyId,
    careGroup: "",
    benefitType: "",
    isSpecializedSupport: false,
    serviceStartDate: "",
    emergencyContacts: [],
    livingNotes: "",
    healthNotes: "",
    sleepStart: DEFAULT_SLEEP.start,
    sleepEnd: DEFAULT_SLEEP.end,
    collectionConsentDate: "",
    healthConsentDate: "",
    isLiveVideoConsented: false,
    liveVideoConsentDate: "",
    isGuardianAlertEnabled: false,
  };
}

export function formOf(detail: RecipientAdminDetail): RecipientForm {
  return {
    name: detail.name,
    birthDate: detail.birthDate,
    gender: detail.gender,
    addressRegion: detail.addressRegion,
    addressDetail: detail.addressDetail,
    phone: detail.phone ?? "",
    agencyId: detail.agencyId,
    careGroup: detail.careGroup,
    benefitType: detail.benefitType,
    isSpecializedSupport: detail.isSpecializedSupport,
    serviceStartDate: detail.serviceStartDate,
    emergencyContacts: detail.emergencyContacts.map((c) => ({ ...c })),
    livingNotes: detail.livingNotes ?? "",
    healthNotes: detail.healthNotes ?? "",
    sleepStart: detail.sleepStart,
    sleepEnd: detail.sleepEnd,
    collectionConsentDate: kstDateOf(detail.collectionConsentedAt),
    healthConsentDate: kstDateOf(detail.healthConsentedAt),
    isLiveVideoConsented: detail.liveVideoConsentedAt !== null,
    liveVideoConsentDate: kstDateOf(detail.liveVideoConsentedAt),
    isGuardianAlertEnabled: detail.isGuardianAlertEnabled,
  };
}

const orNull = (value: string): string | null => (value.trim() === "" ? null : value.trim());
const dateOrNull = (value: string): string | null => (value === "" ? null : kstMidnight(value));

/** 계약 모양의 등록 본문. 필수 칸이 비었으면 빈 문자열로 남겨 스키마가 그 필드를 짚게 합니다. */
function requestOf(form: RecipientForm) {
  return {
    name: form.name.trim(),
    birthDate: form.birthDate,
    gender: form.gender,
    addressRegion: form.addressRegion.trim(),
    addressDetail: form.addressDetail.trim(),
    phone: orNull(form.phone),
    agencyId: form.agencyId,
    careGroup: form.careGroup,
    benefitType: form.benefitType,
    isSpecializedSupport: form.isSpecializedSupport,
    serviceStartDate: form.serviceStartDate,
    emergencyContacts: form.emergencyContacts.map((c) => ({ name: c.name.trim(), relationship: c.relationship.trim(), phone: c.phone.trim() })),
    livingNotes: orNull(form.livingNotes),
    healthNotes: orNull(form.healthNotes),
    sleepStart: form.sleepStart,
    sleepEnd: form.sleepEnd,
    collectionConsentedAt: dateOrNull(form.collectionConsentDate),
    healthConsentedAt: dateOrNull(form.healthConsentDate),
    liveVideoConsentedAt: form.isLiveVideoConsented ? dateOrNull(form.liveVideoConsentDate) : null,
    isGuardianAlertEnabled: form.isGuardianAlertEnabled,
  };
}

/** 필드 경로(`emergencyContacts.0.name`) → 화면 문구 */
export type FieldErrors = Record<string, string>;

/** 폼 값에서 그 경로의 입력이 비었는지 */
function isEmptyAt(form: RecipientForm, field: string): boolean {
  const value = field.split(".").reduce<unknown>((node, key) => (node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined), requestOf(form));
  return value === undefined || value === null || value === "";
}

export type Checked = { ok: true; body: RecipientCreateRequest } | { ok: false; errors: FieldErrors };

/** 저장 전에 계약 스키마로 검사합니다. 실패하면 필드별 사유를 돌려줍니다. */
export function checkForm(form: RecipientForm): Checked {
  const errors: FieldErrors = {};
  if (form.isLiveVideoConsented && form.liveVideoConsentDate === "") {
    errors.liveVideoConsentedAt = "동의했으면 동의일을 입력해 주세요.";
  }
  const result = RecipientCreateRequest.safeParse(requestOf(form));
  if (!result.success) {
    for (const issue of result.error.issues) {
      const field = issue.path.map(String).join(".");
      if (!(field in errors)) errors[field] = fieldReasonText(issue.code, isEmptyAt(form, field));
    }
  }
  if (Object.keys(errors).length > 0 || !result.success) return { ok: false, errors };
  return { ok: true, body: result.data };
}

/** 서버의 400 `VALIDATION_FAILED` 필드별 사유 → 화면 문구 */
export function serverFieldErrors(form: RecipientForm, details: ValidationFailedDetails): FieldErrors {
  const errors: FieldErrors = {};
  for (const { field, reason } of details.fields) {
    if (!(field in errors)) errors[field] = fieldReasonText(reason, isEmptyAt(form, field));
  }
  return errors;
}

/**
 * 수정 본문: 처음 불러온 값과 달라진 필드만 보냅니다. 서버는 주소 필드가 실린 요청이면 "주소 확인 필요"를 지우므로(부록 B 111·135번),
 * 주소를 고치지 않은 저장이 그 표시를 지우지 않게 하려는 것입니다. 바뀐 것이 없으면 `null`.
 */
export function updateBodyOf(original: RecipientForm, next: RecipientCreateRequest): RecipientUpdateRequest | null {
  // 불러온 값이 지금 규칙에 맞지 않으면(옛 자료) 비교할 수 없어 모든 필드를 보냅니다.
  const loaded = RecipientCreateRequest.safeParse(requestOf(original));
  const body: Record<string, unknown> = {};
  for (const key of Object.keys(next) as (keyof RecipientCreateRequest)[]) {
    if (!loaded.success || JSON.stringify(next[key]) !== JSON.stringify(loaded.data[key])) body[key] = next[key];
  }
  return Object.keys(body).length === 0 ? null : (body as RecipientUpdateRequest);
}
