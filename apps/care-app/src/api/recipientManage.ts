import {
  DeviceListItem,
  DeviceRevocationResponse,
  GuardianInviteCreateResponse,
  GuardianInviteListItem,
  RecipientDeviceListItem,
  RecipientDeviceRevocationResponse,
  RecipientGuardian,
  RecipientRegistrationCodeCreateResponse,
  type DeviceUpdateRequest,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

// `ST-040`에서 배정된 담당자가 하는 관리 동작 (명세 02 F-RCP-04·F-AUTH-11·F-DEV-05, 부록 B 356번, 보안 확인 전, 이슈 #958).
// 보호자 관리는 배정된 사회복지사, 대상자 폰과 감지 폰 관리는 배정된 생활지원사입니다. 배정 확인은 서버가 합니다.

/** 목록은 첫 쪽만 받습니다. 대상자 한 명의 보호자·초대 코드·대상자 폰이 100개를 넘는 경우는 없다고 봅니다. */
const LIST_LIMIT = 100;

/** contracts 스키마의 `safeParse`만 씁니다(이 앱은 zod를 직접 가져오지 않음). */
interface Schema<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}

function parse<T>(schema: Schema<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

const recipientPath = (recipientId: string) => `/recipients/${encodeURIComponent(recipientId)}`;

/** 연결 중인 보호자 `GET /recipients/{recipientId}/guardians`. 전화번호는 오지 않습니다. */
export async function listRecipientGuardians(http: Http, recipientId: string): Promise<RecipientGuardian[]> {
  return parse(RecipientGuardian.array(), await http.request<unknown>("GET", `${recipientPath(recipientId)}/guardians?limit=${LIST_LIMIT}`));
}

/** 초대 코드 목록 `GET /recipients/{recipientId}/guardian-invites`. 코드 원문은 오지 않습니다. */
export async function listGuardianInvites(http: Http, recipientId: string): Promise<GuardianInviteListItem[]> {
  return parse(GuardianInviteListItem.array(), await http.request<unknown>("GET", `${recipientPath(recipientId)}/guardian-invites?limit=${LIST_LIMIT}`));
}

/** 초대 코드 만들기 `POST /recipients/{recipientId}/guardian-invites`. 코드 원문은 이 응답에만 있습니다. */
export async function createGuardianInvite(http: Http, recipientId: string): Promise<GuardianInviteCreateResponse> {
  return parse(GuardianInviteCreateResponse, await http.request<unknown>("POST", `${recipientPath(recipientId)}/guardian-invites`));
}

/** 초대 코드 취소 `DELETE /guardian-invites/{inviteId}`. 이미 쓴 코드는 409 `REGISTRATION_CODE_USED`입니다. */
export async function cancelGuardianInvite(http: Http, inviteId: string): Promise<void> {
  await http.request<null>("DELETE", `/guardian-invites/${encodeURIComponent(inviteId)}`);
}

/** 보호자 연결 끊기 `DELETE /guardians/{guardianId}` */
export async function unlinkGuardian(http: Http, guardianId: string): Promise<void> {
  await http.request<null>("DELETE", `/guardians/${encodeURIComponent(guardianId)}`);
}

/** 대상자 폰 등록 현황 `GET /recipients/{recipientId}/recipient-devices` (끊긴 폰 포함, 최신순) */
export async function listRecipientPhones(http: Http, recipientId: string): Promise<RecipientDeviceListItem[]> {
  return parse(RecipientDeviceListItem.array(), await http.request<unknown>("GET", `${recipientPath(recipientId)}/recipient-devices?limit=${LIST_LIMIT}`));
}

/** 대상자 폰 등록 코드 `POST /recipients/{recipientId}/recipient-registration-codes`. 코드 원문은 이 응답에만 있습니다. */
export async function issueRecipientRegistrationCode(http: Http, recipientId: string): Promise<RecipientRegistrationCodeCreateResponse> {
  return parse(RecipientRegistrationCodeCreateResponse, await http.request<unknown>("POST", `${recipientPath(recipientId)}/recipient-registration-codes`));
}

/** 대상자 폰 연결 끊기 `POST /recipient-devices/{recipientDeviceId}/revocation` */
export async function revokeRecipientPhone(http: Http, recipientDeviceId: string): Promise<RecipientDeviceRevocationResponse> {
  return parse(RecipientDeviceRevocationResponse, await http.request<unknown>("POST", `/recipient-devices/${encodeURIComponent(recipientDeviceId)}/revocation`));
}

/** 감지 폰 위치 라벨·표시 이름 수정 `PATCH /devices/{deviceId}`. 데모 모드 허용은 관리자만이라 보내지 않습니다. */
export async function updateDevice(http: Http, deviceId: string, body: Pick<DeviceUpdateRequest, "location" | "label">): Promise<DeviceListItem> {
  return parse(DeviceListItem, await http.request<unknown>("PATCH", `/devices/${encodeURIComponent(deviceId)}`, { body }));
}

/** 감지 폰 토큰 폐기 `POST /devices/{deviceId}/revocation` */
export async function revokeDevice(http: Http, deviceId: string): Promise<DeviceRevocationResponse> {
  return parse(DeviceRevocationResponse, await http.request<unknown>("POST", `/devices/${encodeURIComponent(deviceId)}/revocation`));
}
