/**
 * admin-web 주소. 화면 ID와 이름은 명세 05장 9(관리자 웹 화면 18개)입니다.
 * 주소를 화면에 잇는 일은 `screens.tsx`의 연결 표가 합니다. 이 파일에는 주소 상수만 둡니다.
 */
export const ROUTES = {
  /** `AD-001` 관리자 로그인 */
  login: "/login",
  /** `AD-002` 인증번호 입력. 로그인 과정의 화면이라 보호 경로가 아닙니다. 주소만 잡아 둡니다(화면 연결은 #164). */
  loginCode: "/login/code",
  /** `AD-010` 개요 */
  overview: "/",
  /** `AD-020` 가입 승인 */
  signupApprovals: "/signup-approvals",
  /** `AD-021` 사용자 목록 */
  users: "/users",
  /** `AD-030` 기관 */
  agencies: "/agencies",
  /** `AD-040` 대상자 목록 */
  recipients: "/recipients",
  /** `AD-041` 대상자 등록·수정 — 등록 */
  recipientNew: "/recipients/new",
  /** `AD-041` 대상자 등록·수정 — 수정 */
  recipientEdit: "/recipients/:recipientId/edit",
  /** `AD-042` 대상자 상세. 탭(기본 정보·배정·보호자·기기·대상자 폰)은 이 주소 안에서 고릅니다. */
  recipientDetail: "/recipients/:recipientId",
  /** `AD-043` 기기 등록 QR(창). 메뉴에 두지 않고 `AD-042` 안에서 엽니다. 주소가 필요하면 `AD-042` 아래의 이 주소를 씁니다. */
  deviceRegistration: "/recipients/:recipientId/devices/new",
  /** `AD-050` 기기 목록 */
  devices: "/devices",
  /** `AD-060` 사건 모니터 */
  incidents: "/incidents",
  /** `AD-061` 모의 119 접수 */
  mock119: "/mock-119",
  /** `AD-062` 발송 실패 이력 */
  deliveryFailures: "/delivery-failures",
  /** `AD-063` 보고서·안부확인 조회 */
  reports: "/reports",
  /** `AD-070` 감사 로그 */
  auditLogs: "/audit-logs",
  /** `AD-080` 설정값 조회 */
  settings: "/settings",
  /** `AD-090` 검증용 영상 분석 */
  validationVideos: "/validation-videos",
} as const;
