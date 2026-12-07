// 대상자·담당자 배정 API의 요청·응답 형식 (명세 02 F-RCP-02·03, 06장 2-2, 01장 2·3, 07장 4-2, 부록 B 48·69·135번).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세에 필드 이름이 없어 이 파일에서 정한 이름(명세 반영 PR 전까지 `[제안]`):
// - 대상자 필드: 07장 `recipients` 컬럼을 camelCase로 옮겼습니다(`address_region` → `addressRegion`, `sleep_start` → `sleepStart` 등).
//   `_enc` 컬럼은 `_enc`를 뗀 이름입니다(`address_detail_enc` → `addressDetail`, `phone_enc` → `phone`). 서버가 복호화해서 줍니다.
// - `onlineDeviceCount`(켜져 있는 감지 폰 수. F-RCP-02 3번 경고용), `isAlertReachable`("수신 가능", F-RCP-03 5번).
// - 응답을 역할별로 나눈 `RecipientListItem`(목록)·`RecipientDetail`(담당자·관리자)·`RecipientAdminDetail`(관리자). 필드는 허용 목록으로 고릅니다.
//
// 넣지 않은 것: 보호자 응답(`GD`, 연결된 대상자의 제한 필드와 `agency`, F-RCP-05), `view=dashboard`(8-4, `DashboardItem`),
// `view=offline-cache`(#123), 활동 요약(`/activity`), 대상자 폰 등록 코드(F-AUTH-11), 보호자 초대(F-RCP-04).
// 대리 동의와 서비스를 끝낸 대상자의 자료 보관은 정하지 않았습니다(부록 B 69번). 동의일 입력만 받습니다.
import { z } from "zod";
import { CursorQuery, DateOnly, DateTime, TimeOfDay, Uuid } from "../common.js";
import { BenefitType, CareGroup, RecipientStatus, Role } from "../enums/index.js";

// ── 입력 항목 (F-RCP-02 표) ──

/** 비상연락망 한 사람. 기관용 보고서에만 쓰고, 암호화해 저장합니다(`emergency_contacts_enc`). */
export const EmergencyContact = z.object({
  name: z.string().min(1).max(50),
  relationship: z.string().min(1).max(50),
  phone: z.string().min(1).max(30),
});
export type EmergencyContact = z.infer<typeof EmergencyContact>;

/**
 * 대상자 등록 요청 `POST /recipients` (관리자). 구역(ROI)과 주민등록번호는 받지 않습니다(결정1126 이슈 6).
 * 대상자 번호(`recipientCode`)는 서버가 만듭니다. 등록하면 상태는 `PREPARING`입니다.
 * 필수 항목이 빠지면 400 `VALIDATION_FAILED`와 필드별 사유(`ValidationFailedDetails`)입니다.
 * 취침 시간대의 기본값(22:00~06:00, 한국 시간)은 화면이 채워 보내고 서버는 기본값을 두지 않습니다(설정 키 없음).
 * 동의일은 오프셋을 붙인 시각으로 받습니다. 수집·건강정보 동의가 없어도 등록은 되고, 없으면 `ACTIVE`로 바꿀 수 없습니다.
 */
export const RecipientCreateRequest = z.object({
  name: z.string().min(1).max(50),
  birthDate: DateOnly,
  gender: z.string().min(1).max(20),
  /** 읍·면·동까지 (서식 제13호 표기). */
  addressRegion: z.string().min(1).max(100),
  /** 상세 주소. 암호화해 저장합니다. 119(모의)·사건 대응 화면에서만 조회합니다. */
  addressDetail: z.string().min(1).max(200),
  /** 전화번호. 암호화해 저장합니다. */
  phone: z.string().min(1).max(30).nullish(),
  agencyId: Uuid,
  careGroup: CareGroup,
  benefitType: BenefitType,
  isSpecializedSupport: z.boolean().default(false),
  serviceStartDate: DateOnly,
  emergencyContacts: z.array(EmergencyContact).max(10).default([]),
  /** 생활환경 일반사항. 500자. 기관용 보고서에만 씁니다. */
  livingNotes: z.string().max(500).nullish(),
  /** 기저질환·주의사항. 300자. 암호화해 저장하고 보호자용에서 제외합니다. */
  healthNotes: z.string().max(300).nullish(),
  sleepStart: TimeOfDay,
  sleepEnd: TimeOfDay,
  collectionConsentedAt: DateTime.nullish(),
  healthConsentedAt: DateTime.nullish(),
  /** `null`이면 미동의(영상 송출 없음). */
  liveVideoConsentedAt: DateTime.nullish(),
  isGuardianAlertEnabled: z.boolean().default(false),
});
export type RecipientCreateRequest = z.infer<typeof RecipientCreateRequest>;
export type RecipientCreateRequestInput = z.input<typeof RecipientCreateRequest>;

/** 상태를 바꿀 때 보낼 수 있는 값. `PREPARING`으로는 돌아가지 않습니다. */
export const RecipientStatusChange = z.enum(["ACTIVE", "INACTIVE"]);
export type RecipientStatusChange = z.infer<typeof RecipientStatusChange>;

/**
 * 대상자 수정 요청 `PATCH /recipients/{recipientId}` (관리자). 보낸 필드만 바꿉니다. 한 필드 이상은 있어야 합니다.
 * - 동의를 철회하려면 동의일을 `null`로 보냅니다(수집 동의 철회는 `INACTIVE`와 기기 토큰 폐기를 함께 합니다. #90 뒤 남은 조건).
 * - `status`: `ACTIVE`로 바꾸려면 조건이 모두 맞아야 합니다(409 `RECIPIENT_ACTIVATION_NOT_READY`). `INACTIVE`는 진행 중인 사건이 없을 때만입니다(409 `RECIPIENT_HAS_ACTIVE_INCIDENT`).
 * - `isAddressCheckResolved: true`면 "주소 확인 필요" 표시(`addressCheckRequiredAt`)를 지웁니다. 주소를 고친 요청도 함께 지웁니다(부록 B 111·135번). `false`는 받지 않습니다(값을 채우는 것은 안부확인 저장).
 */
export const RecipientUpdateRequest = RecipientCreateRequest.omit({
  isSpecializedSupport: true,
  emergencyContacts: true,
  isGuardianAlertEnabled: true,
  phone: true,
  livingNotes: true,
  healthNotes: true,
  collectionConsentedAt: true,
  healthConsentedAt: true,
  liveVideoConsentedAt: true,
})
  .partial()
  .extend({
    isSpecializedSupport: z.boolean().optional(),
    emergencyContacts: z.array(EmergencyContact).max(10).optional(),
    isGuardianAlertEnabled: z.boolean().optional(),
    phone: z.string().min(1).max(30).nullable().optional(),
    livingNotes: z.string().max(500).nullable().optional(),
    healthNotes: z.string().max(300).nullable().optional(),
    collectionConsentedAt: DateTime.nullable().optional(),
    healthConsentedAt: DateTime.nullable().optional(),
    liveVideoConsentedAt: DateTime.nullable().optional(),
    status: RecipientStatusChange.optional(),
    isAddressCheckResolved: z.literal(true).optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), { message: "바꿀 항목을 하나 이상 보내 주세요." });
export type RecipientUpdateRequest = z.infer<typeof RecipientUpdateRequest>;

// ── 응답 ──

/**
 * `GET /recipients` 쿼리. 담당자는 배정된 대상자만, 관리자는 전체가 나옵니다.
 * `view`가 없으면 기본 목록(`RecipientListItem`), `dashboard`면 상태 요약을 더한 줄(`DashboardItem`, 명세 06장 8-4)입니다.
 * 명세 06장의 `view=offline-cache`(담당자 폰 저장용 번호·이름·전화번호)는 서버가 아직 없어 넣지 않았습니다(#124가 더함).
 */
export const RecipientListView = z.enum(["dashboard"]);
export type RecipientListView = z.infer<typeof RecipientListView>;

export const RecipientListQuery = CursorQuery.extend({
  status: RecipientStatus.optional(),
  view: RecipientListView.optional(),
});
export type RecipientListQuery = z.infer<typeof RecipientListQuery>;

/**
 * 목록의 `data[]` 한 항목 (담당자·관리자). 상세 주소·전화번호·비상연락망·건강정보는 싣지 않습니다(허용 목록).
 * `addressCheckRequiredAt`은 관리자 응답에만 값이 있고 담당자 응답에서는 `null`입니다.
 */
export const RecipientListItem = z.looseObject({
  id: Uuid,
  recipientCode: z.string(),
  name: z.string(),
  status: RecipientStatus,
  addressRegion: z.string(),
  careGroup: CareGroup,
  agencyId: Uuid,
  serviceStartDate: DateOnly,
  addressCheckRequiredAt: DateTime.nullable(),
});
export type RecipientListItem = z.infer<typeof RecipientListItem>;

/**
 * 상세 `GET /recipients/{recipientId}` (배정된 담당자·관리자). 전화번호는 배정된 담당자에게도 평소에 보여 줍니다(01장 3).
 * 상세 주소·비상연락망·생활환경·기저질환은 싣지 않습니다. 담당자 화면의 상세 주소는 사건 대응 화면(#130)에서만 줍니다.
 * `onlineDeviceCount`는 켜져 있는(온라인) 감지 폰 수입니다. 화면이 `ACTIVE`가 아닌 상태로 바꿀 때 경고하는 데 씁니다(F-RCP-02 3번).
 */
export const RecipientDetail = RecipientListItem.extend({
  birthDate: DateOnly,
  gender: z.string(),
  benefitType: BenefitType,
  isSpecializedSupport: z.boolean(),
  phone: z.string().nullable(),
  sleepStart: TimeOfDay,
  sleepEnd: TimeOfDay,
  collectionConsentedAt: DateTime.nullable(),
  healthConsentedAt: DateTime.nullable(),
  liveVideoConsentedAt: DateTime.nullable(),
  isGuardianAlertEnabled: z.boolean(),
  onlineDeviceCount: z.number().int().nonnegative(),
});
export type RecipientDetail = z.infer<typeof RecipientDetail>;

/**
 * 관리자 응답 (대상자 등록·수정 화면 `AD-041`, 상세 `AD-042`). 상세 주소는 조회할 때마다 감사 로그를 남깁니다(S13).
 * 등록·수정(`POST`·`PATCH`)의 응답도 이 형식입니다.
 */
export const RecipientAdminDetail = RecipientDetail.extend({
  addressDetail: z.string(),
  emergencyContacts: z.array(EmergencyContact),
  livingNotes: z.string().nullable(),
  healthNotes: z.string().nullable(),
});
export type RecipientAdminDetail = z.infer<typeof RecipientAdminDetail>;

/** 409 `RECIPIENT_HAS_ACTIVE_INCIDENT`의 `details`. 화면이 "감지 폰이 켜져 있습니다" 경고를 띄우는 데 씁니다(F-RCP-02 3번). */
export const RecipientHasActiveIncidentDetails = z.object({
  onlineDeviceCount: z.number().int().nonnegative(),
});
export type RecipientHasActiveIncidentDetails = z.infer<typeof RecipientHasActiveIncidentDetails>;

/** `ACTIVE`로 바꾸기 위한 조건 가운데 못 채운 것 (F-RCP-02 1번, F-RCP-03 3·5번, 01장 2). */
export const ActivationMissing = z.enum([
  /** 1차·2차 담당자와 사회복지사 1명 이상이 배정돼 있지 않음 */
  "ASSIGNMENT",
  "COLLECTION_CONSENT",
  "HEALTH_CONSENT",
  /** 온라인 감지 폰이 1대도 없음 */
  "ONLINE_DEVICE",
  /** 1·2차 가운데 "수신 가능"이 아닌 담당자가 있음 */
  "ALERT_UNREACHABLE",
]);
export type ActivationMissing = z.infer<typeof ActivationMissing>;

/** 409 `RECIPIENT_ACTIVATION_NOT_READY`의 `details`. 못 채운 조건을 모두 담습니다. */
export const RecipientActivationNotReadyDetails = z.object({
  missing: z.array(ActivationMissing).min(1),
});
export type RecipientActivationNotReadyDetails = z.infer<typeof RecipientActivationNotReadyDetails>;

// ── 담당자 배정 (F-RCP-03) ──

/** 알림 순서. 1은 1차, 2는 2차 (`recipient_assignments.alert_priority`). */
export const AlertPriority = z.union([z.literal(1), z.literal(2)]);
export type AlertPriority = z.infer<typeof AlertPriority>;

/** 배정 전체 교체 `PUT /recipients/{recipientId}/assignments` (관리자)의 한 항목. `alertPriority`가 `null`이면 알림 순서가 없는 배정입니다. */
export const RecipientAssignmentInput = z.object({
  userId: Uuid,
  alertPriority: AlertPriority.nullable(),
});
export type RecipientAssignmentInput = z.infer<typeof RecipientAssignmentInput>;

/**
 * 전체 교체 요청. 서버가 한 트랜잭션에서 검사하고 바꿉니다.
 * 1차·2차는 서로 다른 `ACTIVE` 담당자 각 1명이고 사회복지사가 1명 이상이어야 합니다.
 * 같은 사람이 겹치면 409 `ASSIGNMENT_CONFLICT`, 그 밖의 위반은 400 `VALIDATION_FAILED`입니다.
 */
export const RecipientAssignmentsReplaceRequest = z.object({
  assignments: z.array(RecipientAssignmentInput).min(1).max(50),
});
export type RecipientAssignmentsReplaceRequest = z.infer<typeof RecipientAssignmentsReplaceRequest>;

/**
 * 배정 조회 `GET /recipients/{recipientId}/assignments` (관리자와 그 대상자에 배정된 담당자)와
 * 전체 교체 `PUT`의 응답 `data[]` 한 항목. 담당자마다 "수신 가능" 여부를 싣습니다(F-RCP-03 5번).
 * 수신 가능은 유효한 푸시 토큰이 1개 이상, 로그인이 살아 있고, 앱의 알림 설정이 꺼져 있지 않은 상태입니다.
 * 전화번호는 싣지 않습니다.
 */
export const RecipientAssignment = z.looseObject({
  userId: Uuid,
  name: z.string(),
  role: Role,
  alertPriority: AlertPriority.nullable(),
  isAlertReachable: z.boolean(),
});
export type RecipientAssignment = z.infer<typeof RecipientAssignment>;
