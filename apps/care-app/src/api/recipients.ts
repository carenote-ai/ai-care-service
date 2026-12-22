import {
  AssignableStaffItem,
  DashboardItem,
  DashboardSummary,
  DeviceListItem,
  DeviceRegistrationCodeCreateResponse,
  DeviceRegistrationCodeStatusResponse,
  type DeviceRegistrationCodeCreateRequest,
  GuardianLinkResponse as GuardianLinkResponseSchema,
  GuardianRecipientListItem, RecipientActivity,
  type GuardianLinkRequest,
  type GuardianLinkResponse,
  RecipientOfflineCacheItem,
  RecipientAssignment,
  RecipientDetail,
  RecipientListItem,
  RecipientStaffDetail,
  type RecipientAssignmentsReplaceRequest,
  type RecipientCreateRequest,
  type RecipientUpdateRequest,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

/**
 * 담당 대상자 목록(대시보드 모양, 명세 6장 8-4). 생활지원사 홈의 "오늘 대상자 목록"에 씁니다.
 * 서버가 아직 `view=dashboard`를 모르고 기본 목록(`RecipientListItem`)을 주면 `level`·`activeIncident` 같은 필드가 없어 화면이 깨지므로,
 * contracts의 `DashboardItem`으로 확인하고 맞지 않으면 화면이 오류 상태(다시 시도)를 보이게 던집니다.
 */
export async function listDashboardRecipients(http: Http): Promise<DashboardItem[]> {
  // 서버는 기본 20명씩 끊어 줍니다. 첫 쪽만 받으면 21명째부터 홈과 안부확인 대상자 고르기에서 빠지므로 끝까지 받습니다(#1068).
  return listDashboardPages(http, "");
}

/**
 * 담당하는 준비 중(`PREPARING`) 대상자와 못 채운 조건(`activationMissing`). 생활지원사 홈 "운영 준비 중" 구역이 씁니다(명세 6장 8-4, 부록 B 356번).
 * 서버가 `activationMissing`을 싣지 않은 항목은 못 채운 조건을 알 수 없으므로 화면이 오류 상태를 보이게 던집니다.
 */
export async function listPreparingRecipients(http: Http): Promise<DashboardItem[]> {
  const items = await listDashboardPages(http, "&status=PREPARING");
  if (items.some((item) => item.activationMissing === undefined)) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return items;
}

/**
 * 보호자에게 연결된 어르신 목록(보호자 홈 `GD-010`, 보호자 범위 `GET /recipients`).
 * 허용 목록 형식(`GuardianRecipientListItem`)이 아닌 응답은 오류 상태로 던져, 점수·주소 같은 값이 화면 근처에 오지 않게 합니다.
 */
export async function listGuardianRecipients(http: Http): Promise<GuardianRecipientListItem[]> {
  const data = await http.request<unknown>("GET", "/recipients");
  const parsed = GuardianRecipientListItem.array().safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * 로그인한 보호자의 추가 연결 `POST /guardians` (`GD-040`, #1002). 201 `{ id, recipientId }`.
 * 쓴 코드는 409 `REGISTRATION_CODE_USED`, 만료·취소·없는 코드는 409 `REGISTRATION_CODE_EXPIRED`, 이미 연결된 어르신은 409 `GUARDIAN_ALREADY_LINKED`.
 */
export async function linkGuardian(http: Http, body: GuardianLinkRequest): Promise<GuardianLinkResponse> {
  const parsed = GuardianLinkResponseSchema.safeParse(await http.request<unknown>("POST", "/guardians", { body }));
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * 대상자의 배정 목록 `GET /recipients/{recipientId}/assignments` (그 대상자에 배정된 담당자와 관리자). 결과 분류 칩을 누를 수 있는지
 * (1·2차 배정자인지) 화면이 보는 데 씁니다. 권한은 서버가 다시 확인합니다.
 */
export async function listRecipientAssignments(http: Http, recipientId: string): Promise<RecipientAssignment[]> {
  const data = await http.request<unknown>("GET", `/recipients/${encodeURIComponent(recipientId)}/assignments`);
  const parsed = RecipientAssignment.array().safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** 목록 한 쪽의 최대 건수(공통 규약 "목록은 커서 방식, `limit` 최대 100"). */
const RECIPIENT_PAGE_LIMIT = 100;

/**
 * 담당 대상자 전부(대시보드 모양)를 커서를 따라 끝까지 받습니다. 서버는 기본 20명씩 끊어 주므로(`nextCursor`), 대상자로 거르는 칸처럼
 * 배정된 모두가 필요한 곳에 씁니다. 같은 대상자가 쪽 사이에 겹쳐 와도 한 번만 담고, 서버가 같은 커서를 되풀이하면 거기서 멈춥니다.
 */
export async function listAllDashboardRecipients(http: Http): Promise<DashboardItem[]> {
  return listDashboardPages(http, "");
}

/** `view=dashboard` 목록을 커서를 따라 끝까지 받습니다. `filter`는 `&status=PREPARING`처럼 덧붙일 조건입니다. */
async function listDashboardPages(http: Http, filter: string): Promise<DashboardItem[]> {
  const items = new Map<string, DashboardItem>();
  const usedCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const path: string = `/recipients?view=dashboard${filter}&limit=${RECIPIENT_PAGE_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await http.requestPage<unknown>("GET", path);
    const parsed = DashboardItem.array().safeParse(page.data);
    if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
    for (const item of parsed.data) items.set(item.id, item);
    const next: string | null = page.meta.nextCursor ?? null;
    cursor = next && !usedCursors.has(next) ? next : null;
    if (cursor) usedCursors.add(cursor);
  } while (cursor);
  return [...items.values()];
}

/** 대시보드(`SW-010`)가 쓰는 대상자 전부와 상단 요약 */
export interface DashboardView {
  items: DashboardItem[];
  summary: DashboardSummary;
}

/**
 * 사회복지사 대시보드(`SW-010`, 명세 06장 8-4). 배정된 대상자를 커서를 따라 끝까지 받고, 상단 요약은 첫 쪽의 `meta.summary`를 씁니다
 * (서버가 쪽과 관계없이 같은 범위 전체를 셉니다). 요약이 없거나 형식이 다르면 오류 상태(다시 시도)를 보이게 던집니다.
 */
export async function getDashboard(http: Http): Promise<DashboardView> {
  const items = new Map<string, DashboardItem>();
  const usedCursors = new Set<string>();
  let summary: DashboardSummary | null = null;
  let cursor: string | null = null;
  do {
    const path: string = `/recipients?view=dashboard&limit=${RECIPIENT_PAGE_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await http.requestPage<unknown>("GET", path);
    const parsed = DashboardItem.array().safeParse(page.data);
    if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
    if (summary === null) {
      const parsedSummary = DashboardSummary.safeParse(page.meta.summary);
      if (!parsedSummary.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
      summary = parsedSummary.data;
    }
    for (const item of parsed.data) items.set(item.id, item);
    const next: string | null = page.meta.nextCursor ?? null;
    cursor = next && !usedCursors.has(next) ? next : null;
    if (cursor) usedCursors.add(cursor);
  } while (cursor);
  return { items: [...items.values()], summary };
}

/** 담당자용 대상자 상세(`ST-040` 개요). 허용 목록 형식이 아닌 응답은 오류 상태로 던집니다. */
export async function getRecipientDetail(http: Http, recipientId: string): Promise<RecipientStaffDetail> {
  const data = await http.request<unknown>("GET", `/recipients/${encodeURIComponent(recipientId)}`);
  const parsed = RecipientStaffDetail.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** 날짜별 활동 요약(`ST-040` 개요·활동). `date`가 없으면 서버가 오늘(한국 시간)로 답합니다. */
export async function getRecipientActivity(http: Http, recipientId: string, date?: string): Promise<RecipientActivity> {
  const search = date ? `?date=${encodeURIComponent(date)}` : "";
  const data = await http.request<unknown>("GET", `/recipients/${encodeURIComponent(recipientId)}/activity${search}`);
  const parsed = RecipientActivity.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** 대상자의 기기 목록(`ST-040` 기기 탭, 명세 02 F-DEV-04). 상태 판정은 서버가 `health`에 담아 줍니다. */
export async function listRecipientDevices(http: Http, recipientId: string): Promise<DeviceListItem[]> {
  const data = await http.request<unknown>("GET", `/recipients/${encodeURIComponent(recipientId)}/devices`);
  const parsed = DeviceListItem.array().safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** 감지 폰 등록 코드 발급 `POST /recipients/{recipientId}/device-registration-codes` (`ST-040` "기기 추가", F-DEV-01) */
export async function issueDeviceRegistrationCode(
  http: Http,
  recipientId: string,
  body: DeviceRegistrationCodeCreateRequest,
): Promise<DeviceRegistrationCodeCreateResponse> {
  const data = await http.request<unknown>("POST", `/recipients/${encodeURIComponent(recipientId)}/device-registration-codes`, { body });
  const parsed = DeviceRegistrationCodeCreateResponse.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** 등록 코드 상태 `GET /device-registration-codes/{codeId}` */
export async function getDeviceRegistrationCodeStatus(http: Http, codeId: string): Promise<DeviceRegistrationCodeStatusResponse> {
  const data = await http.request<unknown>("GET", `/device-registration-codes/${encodeURIComponent(codeId)}`);
  const parsed = DeviceRegistrationCodeStatusResponse.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * 서버 없이 보는 목록용 저장 응답(`GET /recipients?view=offline-cache`, 1·2차로 배정된 대상자의 번호·이름·전화번호). 명세 F-OPS-07.
 * 허용 목록 형식이 아닌 응답은 저장하지 않고 오류로 던집니다(주소·건강정보가 폰에 남지 않게). 커서를 끝까지 읽고, 같은 커서가 되풀이되면 멈춥니다.
 */
export async function listOfflineCache(http: Http): Promise<RecipientOfflineCacheItem[]> {
  const items = new Map<string, RecipientOfflineCacheItem>();
  const usedCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const path: string = `/recipients?view=offline-cache&limit=${RECIPIENT_PAGE_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await http.requestPage<unknown>("GET", path);
    const parsed = RecipientOfflineCacheItem.array().safeParse(page.data);
    if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
    for (const item of parsed.data) items.set(item.id, item);
    const next: string | null = page.meta.nextCursor ?? null;
    cursor = next && !usedCursors.has(next) ? next : null;
    if (cursor) usedCursors.add(cursor);
  } while (cursor);
  return [...items.values()];
}

/**
 * 사회복지사의 대상자 목록(`SW-050`, 기본 `GET /recipients`). 배정된 대상자를 운영 상태와 상관없이 커서를 따라 끝까지 받습니다(이슈 #485).
 * 목록 항목에는 상세 주소·전화번호가 없습니다(`RecipientListItem` 허용 목록).
 */
export async function listManagedRecipients(http: Http): Promise<RecipientListItem[]> {
  const items = new Map<string, RecipientListItem>();
  const usedCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const path: string = `/recipients?limit=${RECIPIENT_PAGE_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await http.requestPage<unknown>("GET", path);
    const parsed = RecipientListItem.array().safeParse(page.data);
    if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
    for (const item of parsed.data) items.set(item.id, item);
    const next: string | null = page.meta.nextCursor ?? null;
    cursor = next && !usedCursors.has(next) ? next : null;
    if (cursor) usedCursors.add(cursor);
  } while (cursor);
  return [...items.values()];
}

/**
 * 사회복지사의 수정 화면 값 `GET /recipients/{id}?view=edit`(`SW-051`, 부록 B 352번). `RecipientDetail`로 확인하고,
 * 혹시 상세 주소 같은 쓰기 전용 값이 실려 와도 허용 목록 밖이라 버립니다.
 */
export async function getRecipientEditView(http: Http, recipientId: string): Promise<RecipientDetail> {
  const data = await http.request<unknown>("GET", `/recipients/${encodeURIComponent(recipientId)}?view=edit`);
  return detailOf(data);
}

/** 사회복지사의 대상자 등록 `POST /recipients`. `agencyId`는 보내지 않습니다(서버가 본인 기관으로 정함). */
export async function createRecipient(http: Http, body: RecipientCreateRequest): Promise<RecipientDetail> {
  const { agencyId: _ignored, ...rest } = body;
  void _ignored;
  return detailOf(await http.request<unknown>("POST", "/recipients", { body: rest }));
}

/** 배정 후보 `GET /recipients/{id}/assignable-staff`(`SW-052`, 배정된 사회복지사, #957). 아이디·이름·역할·수신 가능 여부뿐입니다. */
export async function listAssignableStaff(http: Http, recipientId: string): Promise<AssignableStaffItem[]> {
  const data = await http.request<unknown>("GET", `/recipients/${encodeURIComponent(recipientId)}/assignable-staff`);
  const parsed = AssignableStaffItem.array().safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** 배정 전체 교체 `PUT /recipients/{id}/assignments`(`SW-052`, #957). 저장하는 사회복지사 자신을 빼면 서버가 400(`self_required`)입니다. */
export async function replaceRecipientAssignments(http: Http, recipientId: string, body: RecipientAssignmentsReplaceRequest): Promise<RecipientAssignment[]> {
  const data = await http.request<unknown>("PUT", `/recipients/${encodeURIComponent(recipientId)}/assignments`, { body });
  const parsed = RecipientAssignment.array().safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** 사회복지사의 대상자 수정 `PATCH /recipients/{id}`(배정된 대상자만). 상태·기관·주소 확인함은 보내지 않습니다. */
export async function updateRecipient(http: Http, recipientId: string, body: RecipientUpdateRequest): Promise<RecipientDetail> {
  return detailOf(await http.request<unknown>("PATCH", `/recipients/${encodeURIComponent(recipientId)}`, { body }));
}

/** `RecipientDetail` 허용 목록만 남깁니다(`RecipientListItem`이 느슨한 객체라 남는 키를 직접 버림). */
function detailOf(data: unknown): RecipientDetail {
  const parsed = RecipientDetail.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  const allowed = new Set(Object.keys(RecipientDetail.shape));
  return Object.fromEntries(Object.entries(parsed.data).filter(([key]) => allowed.has(key))) as RecipientDetail;
}
