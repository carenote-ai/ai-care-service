// `SW-051` 사회복지사의 대상자 등록·수정 폼(명세 02 F-RCP-02 표와 6번, 05장 SW-051, 이슈 #485).
// 입력 항목과 검증은 관리자 `AD-041`과 같고(계약 `RecipientCreateRequest`로 검사), 소속 기관 칸은 없습니다(서버가 본인 기관으로 정함).
// 상세 주소·비상연락망·생활환경·기저질환은 사회복지사에게 쓰기만 열려 있습니다(01장 3, 부록 B 352번, 보안 확인 전).
// 그래서 수정할 때는 저장된 값을 받지 않고 빈 칸으로 두며, 사용자가 "새로 입력"을 고르고 채운 칸만 보냅니다(비워 두면 그대로 둠, 05장 SW-051).
// 보호자 공유 알림은 보호자 탭(관리자 `AD-042`, 배정된 사회복지사 `ST-040`)에서만 켜고 끄므로(F-RCP-04 3, 부록 B 356·362번) 이 폼에 없습니다. 등록하면 꺼진 채로 만들어집니다.
import { RecipientCreateRequest, type BenefitType, type CareGroup, type RecipientDetail, type RecipientUpdateRequest, type ValidationFailedDetails } from "@ai-care/contracts";
import { fieldReasonText, kstDateOf, kstMidnight } from "./labels.js";

/**
 * 접힌 "추가 정보 (나중에 입력 가능)" 구역의 필드(05장 SW-051, 부록 B 356번 `[제안]`). 오류가 이 필드에 있으면 구역을 펼칩니다.
 * 필드 이름은 계약 경로의 첫 칸입니다(`emergencyContacts.0.name` → `emergencyContacts`).
 */
export const EXTRA_FIELDS: ReadonlySet<string> = new Set([
  "phone",
  "isSpecializedSupport",
  "emergencyContacts",
  "livingNotes",
  "healthNotes",
  "sleepStart",
  "sleepEnd",
  "liveVideoConsentedAt",
]);

/** 오류 가운데 추가 정보 구역에 있는 것이 있는지 */
export function hasExtraError(errors: FieldErrors): boolean {
  return Object.keys(errors).some((field) => EXTRA_FIELDS.has(field.split(".")[0]!));
}

/** 쓰기만 하는 칸. 수정할 때 "새로 입력"을 고른 칸만 보냅니다. */
export const WRITE_ONLY_FIELDS = ["addressDetail", "emergencyContacts", "livingNotes", "healthNotes"] as const;
export type WriteOnlyField = (typeof WRITE_ONLY_FIELDS)[number];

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
  /** 쓰기만 하는 칸 가운데 이번에 새로 입력해 보낼 칸. 새 등록은 모두 참입니다. */
  replace: Record<WriteOnlyField, boolean>;
}

/**
 * 평소 취침 시간대의 기본값 22:00~06:00(한국 시간). 명세 02 F-RCP-02 표 `[팀장 결정 12/3]`(확인 14)이고,
 * 계약(`RecipientCreateRequest` 주석)이 "화면이 채워 보내고 서버는 기본값을 두지 않는다"로 정했습니다(`AD-041`과 같음).
 */
export const DEFAULT_SLEEP = { start: "22:00", end: "06:00" } as const;

const ALL_REPLACE: Record<WriteOnlyField, boolean> = { addressDetail: true, emergencyContacts: true, livingNotes: true, healthNotes: true };
const NONE_REPLACE: Record<WriteOnlyField, boolean> = { addressDetail: false, emergencyContacts: false, livingNotes: false, healthNotes: false };

/**
 * 새 등록의 처음 값. 서비스 개시일은 `today`(한국 날짜), 대상구분은 "일반", 취침 시간대는 22:00~06:00입니다.
 * 생년월일과 수급여부는 비워 둡니다(05장 SW-051, 부록 B 356번 `[제안]`). 동의일은 체크할 때 채웁니다.
 */
export function emptyForm(today = ""): RecipientForm {
  return {
    name: "",
    birthDate: "",
    gender: "",
    addressRegion: "",
    addressDetail: "",
    phone: "",
    careGroup: "GENERAL",
    benefitType: "",
    isSpecializedSupport: false,
    serviceStartDate: today,
    emergencyContacts: [],
    livingNotes: "",
    healthNotes: "",
    sleepStart: DEFAULT_SLEEP.start,
    sleepEnd: DEFAULT_SLEEP.end,
    collectionConsentDate: "",
    healthConsentDate: "",
    isLiveVideoConsented: false,
    liveVideoConsentDate: "",
    replace: { ...ALL_REPLACE },
  };
}

/** 수정 화면의 처음 값(`GET /recipients/{id}?view=edit`). 쓰기만 하는 칸은 비워 두고 보내지 않습니다. */
export function formOf(detail: RecipientDetail): RecipientForm {
  return {
    ...emptyForm(),
    name: detail.name,
    birthDate: detail.birthDate,
    gender: detail.gender,
    addressRegion: detail.addressRegion,
    phone: detail.phone ?? "",
    careGroup: detail.careGroup,
    benefitType: detail.benefitType,
    isSpecializedSupport: detail.isSpecializedSupport,
    serviceStartDate: detail.serviceStartDate,
    sleepStart: detail.sleepStart,
    sleepEnd: detail.sleepEnd,
    collectionConsentDate: kstDateOf(detail.collectionConsentedAt),
    healthConsentDate: kstDateOf(detail.healthConsentedAt),
    isLiveVideoConsented: detail.liveVideoConsentedAt !== null,
    liveVideoConsentDate: kstDateOf(detail.liveVideoConsentedAt),
    replace: { ...NONE_REPLACE },
  };
}

const orNull = (value: string): string | null => (value.trim() === "" ? null : value.trim());
const dateOrNull = (value: string): string | null => (value === "" ? null : kstMidnight(value));

/**
 * 계약 모양의 등록 본문(`agencyId` 없음). 필수 칸이 비었으면 빈 문자열로 남겨 스키마가 그 필드를 짚게 합니다.
 * 새로 입력하지 않는 쓰기 전용 칸은 검사를 통과하는 자리 값으로 채우고, 보낼 때 뺍니다(`updateBodyOf`).
 */
function requestOf(form: RecipientForm) {
  return {
    name: form.name.trim(),
    birthDate: form.birthDate,
    gender: form.gender,
    addressRegion: form.addressRegion.trim(),
    addressDetail: form.replace.addressDetail ? form.addressDetail.trim() : "-",
    phone: orNull(form.phone),
    careGroup: form.careGroup,
    benefitType: form.benefitType,
    isSpecializedSupport: form.isSpecializedSupport,
    serviceStartDate: form.serviceStartDate,
    emergencyContacts: form.replace.emergencyContacts
      ? form.emergencyContacts.map((c) => ({ name: c.name.trim(), relationship: c.relationship.trim(), phone: c.phone.trim() }))
      : [],
    livingNotes: form.replace.livingNotes ? orNull(form.livingNotes) : null,
    healthNotes: form.replace.healthNotes ? orNull(form.healthNotes) : null,
    sleepStart: form.sleepStart,
    sleepEnd: form.sleepEnd,
    collectionConsentedAt: dateOrNull(form.collectionConsentDate),
    healthConsentedAt: dateOrNull(form.healthConsentDate),
    liveVideoConsentedAt: form.isLiveVideoConsented ? dateOrNull(form.liveVideoConsentDate) : null,
  };
}

/** 필드 경로(`emergencyContacts.0.name`) → 화면 문구 */
export type FieldErrors = Record<string, string>;

function isEmptyAt(form: RecipientForm, field: string): boolean {
  const value = field.split(".").reduce<unknown>((node, key) => (node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined), requestOf(form));
  return value === undefined || value === null || value === "";
}

export type Checked = { ok: true; body: RecipientCreateRequest } | { ok: false; errors: FieldErrors };

/** 저장 전에 계약 스키마로 검사합니다(`AD-041`과 같은 규칙). 실패하면 필드별 사유를 돌려줍니다. */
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
 * 수정 본문: 처음 불러온 값과 달라진 필드와, "새로 입력"을 고르고 채운 쓰기 전용 칸만 보냅니다. 서버는 주소 필드가 실린 요청이면
 * "주소 확인 필요"를 지우므로(부록 B 111·135번) 고치지 않은 주소를 보내지 않습니다. 바뀐 것이 없으면 `null`.
 */
export function updateBodyOf(original: RecipientForm, form: RecipientForm, next: RecipientCreateRequest): RecipientUpdateRequest | null {
  const loaded = RecipientCreateRequest.safeParse(requestOf(original));
  const writeOnly = new Set<string>(WRITE_ONLY_FIELDS);
  const body: Record<string, unknown> = {};
  for (const key of Object.keys(next) as (keyof RecipientCreateRequest)[]) {
    // 소속 기관은 관리자만 바꿉니다(부록 B 352번). 보호자 공유 알림은 이 폼이 아니라 보호자 탭에서 바꿉니다(F-RCP-04 3, 부록 B 356·362번).
    if (key === "agencyId" || key === "isGuardianAlertEnabled") continue;
    if (writeOnly.has(key)) {
      // 새로 입력을 골라도 비워 두면 보내지 않습니다(그대로 둠). 사회복지사는 이 칸을 지우지 못합니다.
      const value = next[key];
      const filled = Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined && value !== "";
      if (form.replace[key as WriteOnlyField] && filled) body[key] = value;
      continue;
    }
    // 불러온 값이 지금 규칙에 맞지 않으면(옛 자료) 비교할 수 없어 그 필드를 보냅니다.
    if (!loaded.success || JSON.stringify(next[key]) !== JSON.stringify(loaded.data[key])) body[key] = next[key];
  }
  return Object.keys(body).length === 0 ? null : (body as RecipientUpdateRequest);
}
