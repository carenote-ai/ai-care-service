// 시드(#89)가 넣는 행의 고정 ID와 로그인 ID. 이후 이슈(#90 대상자·배정, #92 시뮬레이터, #130 사건 조회)와 시험이 같은 값을 씁니다.
// ID는 UUID v4 형식(`…-4…-8…`)으로 정해 두어 `z.uuid()` 검사를 통과합니다. 실제 사람과 무관한 가상 값입니다.
// 담당자·보호자·관리자 ID와 대상자 ID는 앱 mock(`apps/care-app/src/mocks/fixtures.ts`)과 같습니다.

const id = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** 로그인 ID. 앱 mock 계정 이름과 같습니다. 비밀번호와 관리자 이메일은 환경변수(`SEED_*`)로만 넣습니다. */
export const SEED_LOGIN_IDS = {
  careWorker: "TEST-S01",
  socialWorker: "TEST-W01",
  guardian: "TEST-G01",
  admin: "TEST-A01",
} as const;

export const SEED_IDS = {
  agency: id("20000000", 1),
  users: {
    careWorker: id("00000000", 1),
    socialWorker: id("00000000", 3),
    guardian: id("00000000", 4),
    admin: id("00000000", 5),
  },
  recipient: id("10000000", 1),
  assignments: { first: id("30000000", 1), second: id("30000000", 2) },
  guardianLink: id("40000000", 1),
  // `simulator`는 감지 앱 대신 이벤트 시뮬레이터(`tools/device-simulator`, #92)가 쓰는 기기입니다("데모 모드 허용"을 켠 기기).
  devices: { bedroom: id("50000000", 1), livingRoom: id("50000000", 2), simulator: id("50000000", 3) },
  // 이벤트 시뮬레이터(`tools/device-simulator`, #170)가 도움 요청을 보낼 때 쓰는 대상자 폰. 시드의 대상자 한 명에 한 대입니다.
  recipientPhones: { simulator: id("52000000", 1) },
  visitLogs: { visit: id("60000000", 1), phone: id("60000000", 2) },
  incidents: { resolved: id("70000000", 1), dismissed: id("70000000", 2) },
  // 지난 사건 둘이 감지된 카메라(`incident_devices`)의 행 ID. 이 표에는 유일 제약이 없어 고정 ID로 두 번 넣기를 막습니다(#280).
  incidentDevices: { resolved: id("71100000", 1), dismissed: id("71100000", 2) },
  reports: { daily: id("80000000", 1), incident: id("80000000", 2) },
} as const;

/** 가상 대상자 번호(`eval/`의 `TEST-S01`). */
export const SEED_RECIPIENT_CODE = "TEST-S01";

/**
 * 기기 토큰의 식별자(`devices.token_id`). 토큰 자체는 저장하지 않고, 필요할 때 `signDeviceToken({ deviceId, tokenId }, AUTH_JWT_SECRET)`
 * (`backend/api/src/devices/device-token.ts`)로 만듭니다.
 */
export const SEED_DEVICE_TOKEN_IDS = {
  bedroom: "seed-device-token-bedroom",
  livingRoom: "seed-device-token-living-room",
  simulator: "seed-device-token-simulator",
} as const;

/**
 * 대상자 폰 토큰의 식별자(`recipient_devices.token_id`). 토큰 자체는 저장하지 않고, 필요할 때
 * `signRecipientDeviceToken({ recipientDeviceId, tokenId }, AUTH_JWT_SECRET)`(`backend/api/src/recipient-devices/recipient-device-token.ts`)로 만듭니다.
 */
export const SEED_RECIPIENT_PHONE_TOKEN_IDS = {
  simulator: "seed-recipient-phone-token-simulator",
} as const;

/**
 * 로컬 시연에만 넣는 가상 대상자 02~06과 시뮬레이터 기기(#469, `local-demo-recipients.ts`). 관리자 모의 낙상(F-ADM-05)을 연달아 누르려는 것입니다.
 * 운영 시연 시드(`demo.ts`)에는 넣지 않습니다. 번호는 `SEED_IDS`의 값과 겹치지 않습니다.
 */
export const SEED_LOCAL_DEMO = [2, 3, 4, 5, 6].map((n) => ({
  no: n,
  recipientId: id("10000000", n),
  recipientCode: `TEST-S0${n}`,
  name: `가상대상자0${n}`,
  assignments: { first: id("30000000", 2 * n - 1), second: id("30000000", 2 * n) },
  deviceId: id("50000000", n + 2),
  tokenId: `seed-device-token-simulator-0${n}`,
}));
