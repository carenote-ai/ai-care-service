// 기기(`AD-042` 기기 탭, `AD-043` 기기 등록 QR, `AD-050` 기기 목록, 이슈 #94) 호출.
// 경로·본문은 명세 02 F-DEV-01·05와 `@ai-care/contracts`(devices)를 따릅니다. `api/index.ts`는 고치지 않습니다.
import {
  AdminDeviceListItem,
  DeviceListItem,
  DeviceRegistrationCodeCreateResponse,
  DeviceRegistrationCodeStatusResponse,
  DeviceRevocationResponse,
  type DeviceRegistrationCodeCreateRequest,
  type DeviceUpdateRequest,
} from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 관리자 기기 목록 한 쪽 */
export interface AdminDevicePage {
  items: AdminDeviceListItem[];
  nextCursor: string | null;
}

/** 기기 목록 한 쪽의 개수. 규약 5-1의 기본값(20)입니다. */
export const DEVICE_PAGE_SIZE = 20;

/** 대상자 한 명의 기기를 모두 받을 때 한 번에 받는 개수. 규약 5-1의 최대값(100)입니다. */
const RECIPIENT_DEVICE_PAGE_SIZE = 100;

export interface DevicesApi {
  /** `POST /recipients/{recipientId}/device-registration-codes` (관리자). 등록 코드 원문은 이 응답에만 있습니다. */
  issueDeviceRegistrationCode(recipientId: string, body: DeviceRegistrationCodeCreateRequest): Promise<DeviceRegistrationCodeCreateResponse>;
  /** `GET /device-registration-codes/{codeId}` (관리자). `AD-043`이 3초마다 부릅니다. 코드 원문은 오지 않습니다. */
  getDeviceRegistrationCodeStatus(codeId: string): Promise<DeviceRegistrationCodeStatusResponse>;
  /** `GET /recipients/{recipientId}/devices`. 커서를 끝까지 따라가 그 대상자의 기기를 모두 받습니다. */
  listRecipientDevices(recipientId: string): Promise<DeviceListItem[]>;
  /** `GET /devices` (관리자). 커서 방식입니다. */
  listDevices(cursor?: string | null): Promise<AdminDevicePage>;
  /** `PATCH /devices/{deviceId}` (관리자). 위치 라벨·표시 이름을 고칩니다. */
  updateDevice(deviceId: string, body: DeviceUpdateRequest): Promise<DeviceListItem>;
  /** `POST /devices/{deviceId}/revocation` (관리자). 그 기기 토큰은 바로 거부됩니다. */
  revokeDevice(deviceId: string): Promise<DeviceRevocationResponse>;
}

export function createDevicesApi({ authed }: ApiHttp): DevicesApi {
  return {
    async issueDeviceRegistrationCode(recipientId, body) {
      const data = await authed.request<unknown>("POST", `/recipients/${encodeURIComponent(recipientId)}/device-registration-codes`, { body });
      return parsed(DeviceRegistrationCodeCreateResponse, data);
    },
    async getDeviceRegistrationCodeStatus(codeId) {
      const data = await authed.request<unknown>("GET", `/device-registration-codes/${encodeURIComponent(codeId)}`);
      return parsed(DeviceRegistrationCodeStatusResponse, data);
    },
    async listRecipientDevices(recipientId) {
      const items: DeviceListItem[] = [];
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ limit: String(RECIPIENT_DEVICE_PAGE_SIZE) });
        if (cursor) query.set("cursor", cursor);
        const page = await authed.requestPage<unknown>("GET", `/recipients/${encodeURIComponent(recipientId)}/devices?${query.toString()}`);
        items.push(...parsed(DeviceListItem.array(), page.data));
        cursor = page.meta.nextCursor ?? null;
      } while (cursor);
      return items;
    },
    async listDevices(cursor) {
      const query = new URLSearchParams({ limit: String(DEVICE_PAGE_SIZE) });
      if (cursor) query.set("cursor", cursor);
      const page = await authed.requestPage<unknown>("GET", `/devices?${query.toString()}`);
      return { items: parsed(AdminDeviceListItem.array(), page.data), nextCursor: page.meta.nextCursor ?? null };
    },
    async updateDevice(deviceId, body) {
      const data = await authed.request<unknown>("PATCH", `/devices/${encodeURIComponent(deviceId)}`, { body });
      return parsed(DeviceListItem, data);
    },
    async revokeDevice(deviceId) {
      const data = await authed.request<unknown>("POST", `/devices/${encodeURIComponent(deviceId)}/revocation`);
      return parsed(DeviceRevocationResponse, data);
    },
  };
}
