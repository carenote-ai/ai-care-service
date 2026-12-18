// 대상자·담당자 배정 API의 요청·응답 형식 (명세 02 F-RCP-02·03, 06장 2-2, 01장 2·3, 07장 4-2, 부록 B 48·69·135번).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세에 필드 이름이 없어 이 파일에서 정한 이름(명세 반영 PR 전까지 `[제안]`):
// - 대상자 필드: 07장 `recipients` 컬럼을 camelCase로 옮겼습니다(`address_region` → `addressRegion`, `sleep_start` → `sleepStart` 등).
//   `_enc` 컬럼은 `_enc`를 뗀 이름입니다(`address_detail_enc` → `addressDetail`, `phone_enc` → `phone`). 서버가 복호화해서 줍니다.
// - `onlineDeviceCount`(켜져 있는 감지 폰 수. F-RCP-02 3번 경고용), `isAlertReachable`("수신 가능", F-RCP-03 5번).
// - 응답을 역할별로 나눈 `RecipientListItem`(목록)·`RecipientDetail`(담당자·관리자)·`RecipientAdminDetail`(관리자). 필드는 허용 목록으로 고릅니다.
//
// 상세 `GET /recipients/{recipientId}`는 역할마다 형식이 다릅니다(F-RCP-05, 이슈 #120):
// 담당자 `RecipientStaffDetail`, 관리자 `RecipientAdminDetail`, 보호자 `GuardianRecipientListItem`(목록 한 항목과 같음).
// 사회복지사의 등록·수정(`SW-051`, 이슈 #485, 명세 부록 B 352번 `[제안]`, 열람 범위는 보안 확인 전): `POST`·`PATCH`의 응답과
// `GET /recipients/{recipientId}?view=edit`는 `RecipientDetail`입니다. 상세 주소·비상연락망·생활환경·기저질환은 쓰기만 하고 응답에 싣지 않습니다.
// 넣지 않은 것: `view=dashboard`(8-4, `DashboardItem`), `view=offline-cache`(#123),
// 대상자 폰 등록 코드(F-AUTH-11), 보호자 초대·연결(F-RCP-04, `guardians/index.ts`).
// 대리 동의와 서비스를 끝낸 대상자의 자료 보관은 정하지 않았습니다(부록 B 69번). 동의일 입력만 받습니다.
import { z } from "zod";
import { CursorQuery, DateOnly, DateTime, TimeOfDay, Uuid } from "../common.js";
import { DashboardLevel } from "../data/monitoring.js";
import { ActivationMissing, BenefitType, CareGroup, CameraLocation, IncidentType, RecipientStatus, Role } from "../enums/index.js";
import { UserAbsence } from "../users/index.js";

// ── 입력 항목 (F-RCP-02 표) ──

/** 비상연락망 한 사람. 기관용 보고서에만 쓰고, 암호화해 저장합니다(`emergency_contacts_enc`). */
export const EmergencyContact = z.object({
  name: z.string().min(1).max(50),
  relationship: z.string().min(1).max(50),
  phone: z.string().min(1).max(30),
});
export type EmergencyContact = z.infer<typeof EmergencyContact>;

/**
 * 대상자 등록 요청 `POST /recipients` (사회복지사, 관리자). 구역(ROI)과 주민등록번호는 받지 않습니다(결정1126 이슈 6).
 * 사회복지사가 등록하면 `agencyId`는 보내지 않아도 되고, 보내도 쓰지 않고 본인 기관에 만들며, 같은 트랜잭션에서 본인을 배정합니다(1·2차 없음, 부록 B 352번).
 * 관리자는 `agencyId`가 필수입니다. 빠지면 서버가 400 `VALIDATION_FAILED`(`agencyId`, `required`)로 답합니다.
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
  /** 소속 기관. 관리자는 필수(서버가 검사), 사회복지사는 보내지 않아도 되고 보내도 쓰지 않습니다(본인 기관, 부록 B 352번). */
  agencyId: Uuid.optional(),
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
 * 대상자 수정 요청 `PATCH /recipients/{recipientId}` (관리자, 배정된 사회복지사). 보낸 필드만 바꿉니다. 한 필드 이상은 있어야 합니다.
 * - 사회복지사가 `status`·`agencyId`·`isAddressCheckResolved`를 보내면 아무것도 바꾸지 않고 403 `AUTH_ROLE_FORBIDDEN`입니다(부록 B 352번).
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
 * `offline-cache`(담당자 폰 저장용 번호·이름·전화번호, 명세 06장·02 F-OPS-07, 이슈 #123)는 1·2차로 배정된 대상자만 `RecipientOfflineCacheItem`으로 줍니다.
 */
export const RecipientListView = z.enum(["dashboard", "offline-cache"]);
export type RecipientListView = z.infer<typeof RecipientListView>;

export const RecipientListQuery = CursorQuery.extend({
  status: RecipientStatus.optional(),
  view: RecipientListView.optional(),
});
export type RecipientListQuery = z.infer<typeof RecipientListQuery>;

/**
 * 운영 중 전환의 못 채운 조건 `activationMissing` (담당자 응답, 명세 06장 2-2·8-4, F-RCP-02 7번, 부록 B 356번 `[제안]`, #953).
 * `PREPARING` 대상자에만 싣고 운영 중·종료 대상자에는 칸이 없습니다. 서버가 운영 중 전환 검사와 같은 함수로 계산합니다.
 */
export const ActivationMissingField = z.array(ActivationMissing).optional();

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
  activationMissing: ActivationMissingField,
});
export type RecipientListItem = z.infer<typeof RecipientListItem>;

/**
 * `GET /recipients?view=offline-cache`의 `data[]` 한 항목 (담당자 폰의 "서버 없이 보는 목록", 명세 02 F-OPS-07, 이슈 #123).
 * 1·2차 담당자(`alert_priority` 1·2)로 배정된 대상자만 나옵니다. 필드는 아래 허용 목록뿐이고 주소·건강정보·비상연락망은 싣지 않습니다.
 * - `id`: 긴급 푸시의 `recipientId`로 저장한 목록에서 찾는 데 씁니다(02 F-OPS-07 "연결 실패 화면").
 * - `recipientCode`: 대상자 번호(`RC-…`). `phone`: 없으면 `null`이고 화면은 "전화 걸기"를 숨깁니다.
 * 담당자가 아니거나 1·2차가 아니면 빈 목록입니다. 모양은 명세에 없어 이 파일에서 정한 `[제안]`입니다(명세 반영 PR 전까지).
 */
export const RecipientOfflineCacheItem = z.strictObject({
  id: Uuid,
  recipientCode: z.string(),
  name: z.string(),
  phone: z.string().nullable(),
});
export type RecipientOfflineCacheItem = z.infer<typeof RecipientOfflineCacheItem>;

/**
 * 보호자 범위 `GET /recipients`의 `data[]` 한 항목 (보호자 홈 `GD-010`, F-MON-03, 이슈 #146). 연결된(`unlinked_at IS NULL`) 운영 중 대상자만 나옵니다.
 * 필드는 아래 허용 목록뿐입니다. 의심 점수·감지 근거·기기 상태·주소·생년월일·비상연락망·담당자 개인 전화번호는 싣지 않습니다.
 * - `phone`: 연결된 대상자의 전화번호(F-RCP-05 3번). 없으면 `null`이고 화면은 "전화 걸기"를 숨깁니다.
 * - `condition`: 화면의 "정상"·"확인 필요". 대상자 운영 상태(`status`)와 헷갈리지 않게 이름을 나눴습니다. 진행 중인 사건이 있으면 `CHECK_NEEDED`입니다.
 * - `activeIncident`: 진행 중인 사건 요약. 대상자의 `is_guardian_alert_enabled`가 `false`이면 사건이 있어도 `null`입니다(부록 B 63번).
 * - `lastReportDeliveredAt`: 이 보호자에게 전달된 보호자용 보고서 가운데 가장 최근 전달 시각. 없으면 `null`.
 * - `agency`: 대상자 소속 기관의 이름과 대표 전화(`agencies.phone`, G-90). 담당자 개인 번호가 아닙니다.
 */
export const GuardianCondition = z.enum(["NORMAL", "CHECK_NEEDED"]);
export type GuardianCondition = z.infer<typeof GuardianCondition>;

export const GuardianRecipientListItem = z.strictObject({
  id: Uuid,
  name: z.string(),
  phone: z.string().nullable(),
  condition: GuardianCondition,
  activeIncident: z.strictObject({ id: Uuid, type: IncidentType, detectedAt: DateTime }).nullable(),
  lastReportDeliveredAt: DateTime.nullable(),
  agency: z.strictObject({ name: z.string(), phone: z.string() }),
});
export type GuardianRecipientListItem = z.infer<typeof GuardianRecipientListItem>;

/**
 * `GET /recipients/{recipientId}` 쿼리. `view=edit`는 배정된 사회복지사의 등록·수정 화면(`SW-051`)용이고 응답은 `RecipientDetail`입니다.
 * 다른 역할이 보내면 403 `AUTH_ROLE_FORBIDDEN`입니다(이슈 #485, 부록 B 352번 `[제안]`).
 */
export const RecipientDetailView = z.enum(["edit"]);
export type RecipientDetailView = z.infer<typeof RecipientDetailView>;

export const RecipientDetailQuery = z.object({ view: RecipientDetailView.optional() });
export type RecipientDetailQuery = z.infer<typeof RecipientDetailQuery>;

/**
 * 관리자 상세의 바탕(`RecipientAdminDetail`이 더해 씁니다). 생활지원사에게는 주지 않습니다(`RecipientStaffDetail`).
 * 사회복지사의 등록·수정 응답과 `view=edit` 응답도 이 형식입니다(상세 주소·비상연락망·생활환경·기저질환 없음, 부록 B 352번).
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
 * 잘못된 자동 신고(F-INC-04 6번, F-RCP-02 5번, 부록 B 354번 `[제안]`, 보안 확인 전):
 * - `falseAutoCallCount`: 최근 `alert.false_call_window_day`일 안에 오탐으로 분류된(`incidents.outcome_at` 기준) 자동 신고 사건 수.
 *   자동 신고는 119(모의) 접수 기록의 `trigger`가 `MANUAL`이 아닌 것입니다. 테스트 사건과 모의 낙상 사건은 세지 않습니다.
 * - `isFalseAutoCallWarning`: `falseAutoCallCount`가 `alert.false_call_alert_count` 이상이면 참. `AD-042` 기본 정보 탭의 경고에 씁니다.
 *   기준값은 서버 설정에만 있어 화면이 다시 계산하지 않습니다.
 */
export const RecipientAdminDetail = RecipientDetail.extend({
  addressDetail: z.string(),
  emergencyContacts: z.array(EmergencyContact),
  livingNotes: z.string().nullable(),
  healthNotes: z.string().nullable(),
  falseAutoCallCount: z.number().int().nonnegative(),
  isFalseAutoCallWarning: z.boolean(),
});
export type RecipientAdminDetail = z.infer<typeof RecipientAdminDetail>;

/**
 * 담당자(생활지원사·사회복지사) 상세 `GET /recipients/{recipientId}` (`ST-040` 개요, F-RCP-05 3번, 이슈 #120). 배정된 대상자만입니다.
 * 필드는 아래 허용 목록뿐입니다. 생년월일·주소·수급여부·기저질환·비상연락망·생활환경은 싣지 않습니다.
 * - `age`: 만 나이(한국 날짜 기준).
 * - `level`: `ST-040`의 "현재 상태 색". 대시보드(8-4)와 같은 규칙입니다. `[제안]`
 * - `assignees`: 담당자(1차·2차, 생활지원사, 사회복지사). 담당자의 전화번호는 싣지 않습니다(01장 3).
 */
export const RecipientStaffDetail = z.strictObject({
  id: Uuid,
  recipientCode: z.string(),
  name: z.string(),
  age: z.number().int().nonnegative(),
  gender: z.string(),
  careGroup: CareGroup,
  status: RecipientStatus,
  level: DashboardLevel,
  phone: z.string().nullable(),
  assignees: z.array(z.strictObject({ userId: Uuid, name: z.string(), role: Role, alertPriority: z.union([z.literal(1), z.literal(2)]).nullable() })),
  /** 못 채운 조건(준비 중일 때만. 운영 중이면 칸이 없습니다). `ST-040`의 "운영 준비 중" 체크리스트가 씁니다. */
  activationMissing: ActivationMissingField,
});
export type RecipientStaffDetail = z.infer<typeof RecipientStaffDetail>;

/** `GET /recipients/{recipientId}/activity` 쿼리. `date`는 한국 날짜이고 없으면 오늘입니다(G-99, 부록 B 229번). */
export const RecipientActivityQuery = z.object({ date: DateOnly.optional() });
export type RecipientActivityQuery = z.output<typeof RecipientActivityQuery>;

/**
 * 날짜별 활동 요약 (배정된 담당자, `ST-040` 개요·활동 탭, 이슈 #120). 필드 이름은 명세에 없어 `[제안]`입니다.
 * 같은 1분을 여러 카메라가 봤으면 한 대만 셉니다(F-DET-06 3번).
 * - `cameras`: 그날 사람이 보인 카메라. 활동 시간이 긴 순서입니다.
 * - `hourly`: 0~23시 24칸. `activityIndex`는 그 시간 1분 값의 평균(0~1)이고 자료가 없으면 `null`입니다.
 *   `isDisconnected`는 이미 지난 시간 가운데 어느 기기의 heartbeat도 `device.offline_threshold_sec` 넘게 없던 구간이 걸친 칸입니다
 *   (F-DEV-04, 화면은 회색). 그 시간에 활동 값이 함께 있을 수 있습니다.
 */
export const RecipientActivity = z.strictObject({
  date: DateOnly,
  postureMinutes: z.strictObject({
    standing: z.number().int().nonnegative(),
    sitting: z.number().int().nonnegative(),
    lying: z.number().int().nonnegative(),
    absent: z.number().int().nonnegative(),
  }),
  cameras: z.array(
    z.strictObject({
      deviceId: Uuid,
      location: CameraLocation,
      label: z.string(),
      activeMinutes: z.number().int().nonnegative(),
    }),
  ),
  hourly: z
    .array(
      z.strictObject({
        hour: z.number().int().min(0).max(23),
        activityIndex: z.number().min(0).max(1).nullable(),
        isDisconnected: z.boolean(),
      }),
    )
    .length(24),
});
export type RecipientActivity = z.infer<typeof RecipientActivity>;

/** 409 `RECIPIENT_HAS_ACTIVE_INCIDENT`의 `details`. 화면이 "감지 폰이 켜져 있습니다" 경고를 띄우는 데 씁니다(F-RCP-02 3번). */
export const RecipientHasActiveIncidentDetails = z.object({
  onlineDeviceCount: z.number().int().nonnegative(),
});
export type RecipientHasActiveIncidentDetails = z.infer<typeof RecipientHasActiveIncidentDetails>;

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
  /**
   * 그 담당자의 진행 중이거나 예정인 부재(F-RCP-06, `AD-042` 배정 탭의 부재 표시, 부록 B 101번). 없으면 `null`.
   * 기간만 싣고 사유는 없습니다. 옛 서버의 응답도 읽도록 선택으로 둡니다.
   */
  absence: UserAbsence.nullable().optional(),
});
export type RecipientAssignment = z.infer<typeof RecipientAssignment>;

/**
 * 배정 후보 `GET /recipients/{recipientId}/assignable-staff` (관리자, 배정된 사회복지사)의 `data[]` 한 항목
 * (명세 06장 2-2, F-RCP-03 1번, 부록 B 356번 `[제안]`, 보안 확인 전). 그 대상자 기관의 `ACTIVE` 생활지원사·사회복지사입니다.
 * 필드는 아래 허용 목록뿐입니다(전화번호·이메일 없음). 커서 없이 전체를 줍니다.
 * `isAlertReachable`은 `RecipientAssignment`와 같은 "수신 가능" 값입니다(F-RCP-03 5번).
 */
export const AssignableStaffItem = z.strictObject({
  userId: Uuid,
  name: z.string(),
  role: z.enum(["CARE_WORKER", "SOCIAL_WORKER"]),
  isAlertReachable: z.boolean(),
});
export type AssignableStaffItem = z.infer<typeof AssignableStaffItem>;

/**
 * 사회복지사가 `PUT /recipients/{recipientId}/assignments`에서 자기 자신을 뺐을 때의 400 `VALIDATION_FAILED` `details`
 * (F-RCP-03 1번, 부록 B 356번 `[제안]`). 오류 코드·상태 코드는 기존 그대로이고 `details`만 이 모양입니다.
 * 입력값은 담지 않습니다(`ValidationFailedDetails`와 같은 원칙).
 */
export const AssignmentSelfRequiredDetails = z.strictObject({ assignments: z.literal("self_required") });
export type AssignmentSelfRequiredDetails = z.infer<typeof AssignmentSelfRequiredDetails>;
