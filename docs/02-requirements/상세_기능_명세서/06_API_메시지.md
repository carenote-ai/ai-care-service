# 06. API · 메시지 형식

> [상세 기능 명세서](README.md)의 6장입니다. 형식의 단일 기준은 `packages/contracts`이며, 이 장은 contracts를 작성할 때의 입력입니다.
> URL·응답 형식·상태 코드·값 형식은 공통 규약 5장을 그대로 따릅니다. 여기서는 목록과 핵심 예시만 적습니다.
> 이 장의 경로·필드 이름은 규약에 맞춰 이 명세서가 정한 `[제안]`입니다. API 명세(#4)와 이벤트 JSON 형식(#3)을 확정할 때 이 장을 기준으로 씁니다.

---

## 1. 공통

| 항목 | 규칙 |
|---|---|
| 접두사 | `/api/v1` |
| 인증 | `Authorization: Bearer <토큰>`. 사용자 토큰과 기기 토큰을 토큰 안의 종류로 구분. 사용자 접근 토큰은 JWT(HS256)이고 종류 값은 `typ`(`USER`) (v0.16 `[제안]`, 부록 B 237번, 보안 파트 검토) |
| 성공 응답 | `{ "data": …, "meta": { "traceId": "…" } }` |
| 목록 | 커서 방식 `?cursor=…&limit=20` (최대 100), `meta.nextCursor` |
| 실패 응답 | `{ "error": { "code", "message", "details", "traceId" } }`. 코드는 [01_공통_기준.md](01_공통_기준.md) 9장 |
| 권한 | 역할 확인(라우터) + 배정·연결 확인(서비스 계층) |
| 테스트 구분 | 사건·보고서 목록 API는 `isTest` 파라미터로 테스트 건을 넣거나 뺌. 목록 API는 기본으로 넣고(화면에 "테스트" 배지), 통계와 관리자 개요는 기본으로 뺌. 기기 이벤트의 테스트 여부는 요청에 싣지 않고 서버가 정함(F-DET-08) |
| 최소 버전 | 앱 셸과 감지 앱은 요청에 자기 버전을 싣고, 앱 셸이 최소 지원 버전보다 낮으면 403 `CLIENT_VERSION_UNSUPPORTED`. 감지 앱(기기 토큰)의 요청에는 내지 않고 기기 목록 경고와 Discord 알림만 합니다(F-DEV-06 4번, v0.14에서 고침, 부록 B 161번). 사건이 진행 중인 담당자의 긴급 API 요청에는 내지 않습니다. 보안 차단 버전(`auth.security_blocked_version`)보다 낮으면 사건 중에도 내고 `details.reason`을 `SECURITY_BLOCKED`로 합니다. 버전 구분은 `[팀장 결정 12/3]` (회의1202 28번) |
| 앱 버전 헤더 | 앱 셸, 감지 앱, 대상자 폰 앱은 모든 요청에 `X-App-Version: <버전>`을 싣습니다. 헤더가 없거나 최소 지원 버전 값(`auth.min_supported_version`, `device.min_supported_app_version`)이 비어 있으면 검사하지 않습니다. v0.12 `[제안]` (부록 B 110번) 버전은 Android의 `versionName`이고 `주.부.수` 숫자 세 개입니다(예: `1.2.0`). 크기는 앞자리부터 숫자로 견줍니다(`1.10.0`이 `1.9.0`보다 높음). 설정 키의 값도 같은 형식입니다. 헤더 값이 이 형식이 아니면 헤더가 없는 것으로 봅니다. APK 파일 이름에 쓰는 `versionCode`(F-OPS-07)와는 다른 값입니다. v0.18 `[제안]` (부록 B 257번) |
| 서버 시각 | 기기 토큰과 대상자 폰 토큰으로 부른 응답에는 `meta.serverTime`을 싣습니다. 감지 폰은 자기 시계와의 차이를 보정해 취침 시간대를 판정합니다(F-DEV-04). `[팀장 결정 12/3]` (48번. 공통 규약 변경은 팀원 승인 필요) |
| 옛 형식과 새 형식 | 요청, 이벤트, 메시지의 형식이 바뀌어도 받는 쪽은 옛 형식과 새 형식을 둘 다 읽습니다. 앱 안의 긴급 화면(내장본)은 앱을 업데이트해야 바뀌기 때문입니다. `[확정]` (회의1202 14번) |

권한 열의 약어: `CW` 생활지원사 · `SW` 사회복지사 · `GD` 보호자 · `AD` 관리자 · `기기` 기기 토큰 · `대상자 폰` 대상자 폰 토큰(F-AUTH-11) · `담당자` CW·SW · `1·2차` 그 대상자의 1·2차 배정자 · `없음` 인증 없이 호출

## 2. REST API 목록

### 2-1. 계정·인증

| 메서드 | 경로 | 권한 | 기능 | 요약 |
|---|---|---|---|---|
| POST | `/users` | 없음 | F-AUTH-01, 03 | 담당자 가입 신청, 보호자 가입(초대 코드). 본문의 `role`로 나눔. `GUARDIAN`은 `inviteCode`와 `relationship`이 필수이고 응답 `status`는 `ACTIVE` (v0.19 `[제안]`, 부록 B 342번) |
| GET | `/users` | AD | F-AUTH-02 | 사용자 목록 (`status`, `role` 필터) |
| POST | `/users/{userId}/approval` | AD | F-AUTH-02 | 승인(역할 확정)·반려 |
| PATCH | `/users/{userId}` | AD | F-AUTH-09 | 정지·해제, 임시 비밀번호 초기화 |
| GET | `/users/me` | 로그인 | F-AUTH-05 | 내 정보(역할, 상태). 응답 `id`, `name`, `role`, `status`, `agencyName`(없으면 `null`), `hasAlertAssignment`, `mustChangePassword` (v0.19 `[제안]`, 부록 B 269번) |
| GET | `/users/me/summary` | 로그인 | F-MON-02, F-NTF-04 | 홈 화면용 건수 (8-5) |
| PATCH | `/users/me` | 로그인 | F-AUTH-07, 09 | 내 정보·비밀번호 변경. 임시 비밀번호 뒤의 변경(`CM-011`)도 `P0`(F-AUTH-09, v0.14에서 고침, 부록 B 149번) |
| POST | `/users/me/reapplication` | 로그인 (반려된 계정) | F-AUTH-02 | 반려된 가입을 고쳐 다시 신청 `[팀장 결정 12/1]` |
| GET | `/users/me/absence` | CW, SW | F-RCP-06 | 내 부재 기간 (`P2`, v0.12 `[제안]`, 부록 B 101번). 응답 `startsAt`, `endsAt`, `isActive`, 없으면 `null` (v0.19 `[제안]`, 부록 B 361번) |
| PUT | `/users/me/absence` | CW, SW | F-RCP-06 | 부재 기간 설정 (`startsAt`, `endsAt`, 한국 시간). 진행 중이거나 예정인 부재는 1건 (`P2`) |
| DELETE | `/users/me/absence` | CW, SW | F-RCP-06 | 부재 해제 (`P2`) |
| POST | `/auth/sessions` | 없음 | F-AUTH-04, 10 | 로그인. 응답에 계정 상태와 `mustChangePassword` 포함. 관리자는 토큰 대신 `challengeId`를 받고 인증번호 메일이 감. 본문에 `clientType`(`CARE_APP`·`ADMIN_WEB`)을 받아 어느 쪽 로그인인지 가림 (v0.15 `[제안]`, 부록 B 172번). 관리자 응답에 `challengeId`와 함께 `expiresAt` (v0.15 `[제안]`, 부록 B 222번). 본문 `tokenDelivery`(`BODY`·`COOKIE`, 기본 `BODY`. `ADMIN_WEB`은 `COOKIE`만)로 갱신 토큰을 본문 또는 `HttpOnly` 쿠키로 줌 (v0.16 `[제안]`, 부록 B 236번, 보안 파트 검토). 토큰을 주는 응답은 `accessToken`, `accessTokenExpiresAt`, `refreshToken`(`COOKIE`면 `null`), `refreshTokenExpiresAt`, `accountStatus`, `mustChangePassword` (v0.19 `[제안]`, 부록 B 268번) |
| POST | `/auth/tokens` | 없음 (갱신 토큰) | F-AUTH-04 | 접근 토큰 갱신. 갱신할 때마다 갱신 토큰을 새 값으로 바꿈(12/15 `[제안]`, 부록 B 335번, 보안 확인 전). 응답 `accessToken`, `accessTokenExpiresAt`, `refreshToken`, `refreshTokenExpiresAt`. `refreshToken`은 본문으로 부른 갱신에서 새 값이 생겼을 때만 있고, 쿠키로 부르면 `null`이며 새 값은 쿠키로 감. 쿠키로 부르면 `X-Requested-With: carenote-web`과 `Origin` 허용 목록을 검사 (v0.16 `[제안]`, 부록 B 236·237번, 보안 파트 검토) |
| DELETE | `/auth/sessions/current` | 로그인 | F-AUTH-04 | 로그아웃. 본문에 `pushTokenId`(선택)를 받고, 있으면 그 푸시 토큰도 폐기 (v0.15 `[제안]`, 부록 B 173번) |
| POST | `/auth/sessions/challenges/{challengeId}` | 없음 | F-AUTH-10, 12 | 관리자 로그인 인증번호 확인. 메일이 오지 않으면 인증번호 대신 백업 코드(`backupCode`)를 받음(`P1`). 맞으면 토큰 발급. 확인 실패 응답에 `remainingAttempts`·`expiresAt` (v0.15 `[제안]`, 부록 B 222번) |
| POST | `/auth/sessions/challenges/{challengeId}/resend` | 없음 | F-AUTH-10 | 인증번호 다시 받기 (60초에 한 번). 응답에 `remainingAttempts`·`expiresAt` (v0.15 `[제안]`, 부록 B 222번) |
| POST | `/push-tokens` | 로그인 (승인 대기 계정도 허용), 대상자 폰 | F-AUTH-06, F-AUTH-11 | 푸시 토큰 등록 |
| PATCH | `/push-tokens/{pushTokenId}` | 로그인, 대상자 폰 | F-AUTH-06 | 앱의 알림 권한과 "긴급" 채널이 꺼졌는지 보고 (회의1202 44번) |
| DELETE | `/push-tokens/{pushTokenId}` | 로그인 | F-AUTH-06 | 푸시 토큰 삭제 |
| POST | `/recipients/{recipientId}/recipient-registration-codes` | AD, CW(배정) | F-AUTH-11 | 대상자 폰 등록 코드(QR) 발급 (`P1`). CW는 자신이 배정된 대상자만, 아니면 404 `RESOURCE_NOT_FOUND`(없는 대상과 같은 응답, 부록 B 27번) (v0.19 `[제안]`, 부록 B 356번. 이전에는 AD만. 권한 확대는 **보안 확인 전**) |
| GET | `/recipients/{recipientId}/recipient-devices` | AD, CW(배정) | F-AUTH-11 | 대상자 폰 등록 현황 (v0.19 `[제안]`, 부록 B 356번. 이전에는 AD만. 권한 확대는 **보안 확인 전**) |
| POST | `/recipient-devices` | 없음 (등록 코드) | F-AUTH-11 | 등록 코드를 대상자 폰 토큰으로 교환 |
| GET | `/recipient-devices/me` | 대상자 폰 | F-AUTH-11 | 등록 상태, 진행 중인 도움 요청과 본인 확인 |
| POST | `/recipient-devices/{recipientDeviceId}/revocation` | AD, CW(배정) | F-AUTH-11 | 대상자 폰 연결 끊기. 이후 401 `DEVICE_TOKEN_REVOKED`. CW는 그 폰의 대상자에 배정되어 있어야 함 (v0.19 `[제안]`, 부록 B 356번. 이전에는 AD만. 권한 확대는 **보안 확인 전**) |

### 2-2. 기관·대상자·배정

| 메서드 | 경로 | 권한 | 기능 | 요약 |
|---|---|---|---|---|
| GET, POST | `/agencies` | AD. 인증 없이 GET을 부르면 가입 화면용으로 ID와 이름만 줌 | F-RCP-01 | 기관 목록·등록 |
| PATCH | `/agencies/{agencyId}` | AD | F-RCP-01 | 기관 수정 |
| GET | `/recipients` | 담당자, GD, AD | F-RCP-02, 05, F-MON-01, F-OPS-07 | 대상자 목록. 담당자 응답은 기본 목록에서도 `PREPARING` 항목마다 `activationMissing`을 싣습니다(`SW-050`의 "남은 조건 n개", v0.19 `[제안]`, 부록 B 356번). `view=dashboard`면 상태 요약 포함(기본은 `ACTIVE`만, `status=PREPARING`이면 준비 중 대상자와 항목마다 `activationMissing`, 8-4. 생활지원사 홈의 "운영 준비 중" 구역이 씀. v0.19 `[제안]`, 부록 B 356번). `view=offline-cache`면 1·2차로 배정된 대상자의 번호·이름·전화번호만 줌(담당자 폰 저장용, 주소·건강정보 없음) `[팀장 결정 12/3]` (23번). 보호자 범위의 항목에 `agency: { name, phone }`(기관명과 기관 대표 전화) (v0.15 `[제안]`, 부록 B 220번) |
| POST | `/recipients` | SW, AD | F-RCP-02 | 대상자 등록. `agencyId`는 관리자만 필수. 사회복지사가 등록하면 `agencyId`와 상관없이(보내지 않아도 됨) 본인 기관에 생기고 같은 트랜잭션에서 본인이 배정됨(1·2차 없음). 사회복지사도 보호자 공유 알림(`isGuardianAlertEnabled`)을 켜서 보낼 수 있음(바뀜(12/18, 부록 B 356번): 이전에는 403). 사회복지사의 응답은 `RecipientDetail`(상세 주소·비상연락망·생활환경·기저질환 없음) (v0.19 `[제안]`, 부록 B 352번) |
| GET | `/recipients/{recipientId}` | 담당자, GD, AD | F-RCP-02, 05 | 대상자 상세 (역할별 필드). 쿼리 `view=edit`는 배정된 사회복지사의 수정 화면(`SW-051`)용으로 `RecipientDetail`을 줌. 다른 역할은 403 `AUTH_ROLE_FORBIDDEN` (v0.19 `[제안]`, 부록 B 352번). 담당자 응답에는 준비 중인 대상자일 때 `activationMissing`(못 채운 조건, `ActivationMissing` 배열. 운영 중이면 없음)이 있음(v0.19 `[제안]`, 부록 B 356번). 관리자 응답(`RecipientAdminDetail`, 등록·수정 응답 포함)에는 잘못된 자동 신고 수 `falseAutoCallCount`와 경고 여부 `isFalseAutoCallWarning`(F-INC-04 6번)이 있음 (v0.19 `[제안]`, 부록 B 354번) |
| PATCH | `/recipients/{recipientId}` | AD, SW(배정) | F-RCP-02, 04 | 수정, 상태 변경, 공유 알림 켜기·끄기. 사회복지사는 배정된 대상자만 고치고, `agencyId`·`isAddressCheckResolved`를 보내거나 `status`에 `INACTIVE` 말고 다른 값(`ACTIVE`, `PREPARING`)을 보내면 403 `AUTH_ROLE_FORBIDDEN`. 사회복지사는 `status: "INACTIVE"`(운영 종료)와 `isGuardianAlertEnabled`를 보낼 수 있음(바뀜(12/18, 부록 B 356번): 이전에는 `status`·`isGuardianAlertEnabled`도 403. **보안 확인 전**). 사회복지사의 응답은 `RecipientDetail` (v0.19 `[제안]`, 부록 B 352번). `ACTIVE`로 바꾸려면 온라인 감지 폰이 1대 이상 있어야 함(46번). 동의일을 저장하면 운영 조건을 다시 검사해 맞으면 자동으로 `ACTIVE`로 바꿈(2장 F-RCP-02 7번, 부록 B 356번). `isAddressCheckResolved: true`를 보내면 "주소 확인 필요" 표시(`recipients.address_check_required_at`)를 지움. 주소를 고친 요청도 함께 지움(v0.14 `[제안]`, 부록 B 135번) |
| GET | `/recipients/{recipientId}/activity` | 담당자 | F-RCP-05 | 날짜별 활동 요약. 쿼리 `date`(`YYYY-MM-DD`, 한국 시간. 없으면 오늘) (v0.15 `[제안]`, 부록 B 229번) |
| GET, PUT | `/recipients/{recipientId}/assignments` | AD, SW(배정) (GET은 담당자도) | F-RCP-03 | 배정 조회·전체 교체. SW의 PUT은 자신이 배정된 대상자만(404 `RESOURCE_NOT_FOUND`(없는 대상과 같은 응답, 부록 B 27번))이고 자신을 빼면 400 `VALIDATION_FAILED`(`details: { "assignments": "self_required" }`). 저장 뒤 운영 조건을 다시 검사 (v0.19 `[제안]`, 부록 B 356번. 이전에는 AD만. 권한 확대는 **보안 확인 전**) |
| GET | `/recipients/{recipientId}/assignable-staff` | AD, SW(배정) | F-RCP-03 | 배정 후보: 그 대상자 기관의 `ACTIVE` 생활지원사·사회복지사. 항목은 `userId`, `name`, `role`, `isAlertReachable`뿐(전화번호·이메일 없음). 커서 없이 전체 (v0.19 `[제안]`, 부록 B 356번, 보안 확인 전) |
| GET | `/recipients/{recipientId}/guardians` | AD, SW(배정) | F-RCP-04 | 연결된 보호자(커서). `id`(연결), `userId`, `name`, `relationship`, `linkedAt` (v0.19 `[제안]`, 부록 B 342번) |
| POST | `/recipients/{recipientId}/guardian-invites` | AD, SW(배정) | F-RCP-04 | 보호자 초대 코드 발급. 응답 `inviteId`, `code`(이 응답에만), `expiresAt` (v0.19 `[제안]`, 부록 B 342번) |
| GET | `/recipients/{recipientId}/guardian-invites` | AD, SW(배정) | F-RCP-04 | 초대 코드 목록(커서). `id`, `status`(`PENDING`·`USED`·`CANCELLED`·`EXPIRED`), `createdAt`, `expiresAt`, `usedAt`, `cancelledAt`. 코드 원문은 없음 (v0.19 `[제안]`, 부록 B 342번) |
| DELETE | `/guardian-invites/{inviteId}` | AD, SW(배정) | F-RCP-04 | 초대 코드 취소. 204. 이미 쓴 코드는 409 `REGISTRATION_CODE_USED` (v0.19 `[제안]`, 부록 B 342번) |
| POST | `/guardians` | GD | F-AUTH-03 | 이미 가입한 보호자가 초대 코드로 대상자 추가 연결. 본문 `inviteCode`·`relationship`, 201 `data`는 `id`(연결)·`recipientId`(이름·주소 없음). 코드 오류는 `POST /users`의 보호자 가입과 같음. 이미 연결 중인 대상자면 409 `GUARDIAN_ALREADY_LINKED`이고 코드는 쓰이지 않음 (v0.19 `[제안]`, 부록 B 364번) |
| DELETE | `/guardians/{guardianId}` | AD, SW(배정) | F-RCP-04 | 보호자 연결 해제. 204. 보호자 관련 다섯 경로의 SW 권한은 자신이 배정된 대상자만(404 `RESOURCE_NOT_FOUND`(없는 대상과 같은 응답, 부록 B 27번)) (v0.19 `[제안]`, 부록 B 356번. 이전에는 AD만. 권한 확대는 **보안 확인 전**) |

### 2-3. 기기

| 메서드 | 경로 | 권한 | 기능 | 요약 |
|---|---|---|---|---|
| POST | `/recipients/{recipientId}/device-registration-codes` | AD, CW(배정) | F-DEV-01 | 등록 코드(QR) 발급. CW는 자신이 배정된 대상자만, 아니면 404 `RESOURCE_NOT_FOUND`(없는 대상과 같은 응답, 부록 B 27번) (바뀜(12/15 사용자 결정, 부록 B 334번): 이전에는 AD만. 권한 확대는 **보안 확인 전**입니다(부록 B 334번).) |
| GET | `/device-registration-codes/{codeId}` | AD, CW(배정) | F-DEV-01 | 등록 코드 상태(대기·사용됨·만료)와 등록된 기기. CW는 자신이 배정된 대상자의 코드만 (v0.19 `[제안]`, 부록 B 334번. 이전에는 AD만. 권한 확대는 **보안 확인 전**입니다(부록 B 334번).) |
| GET | `/recipients/{recipientId}/devices` | 담당자, AD | F-DEV-04 | 대상자의 기기 목록 |
| GET | `/devices` | AD | F-DEV-04 | 전체 기기 목록 |
| POST | `/devices` | 없음 (등록 코드) | F-DEV-02 | 등록 코드를 기기 토큰으로 교환. 요청에 감지 폰의 FCM 토큰 `fcmToken`을 함께 실음(v0.14 `[제안]`, 부록 B 134번). 요청·응답 이름과 오류는 이 표 아래 "`POST /devices` 요청·응답"을 봄(v0.19 `[제안]`, 부록 B 301~303번) |
| PATCH | `/devices/{deviceId}` | AD, CW(배정) | F-DEV-01, F-DEV-05, F-DET-08 | 위치 라벨·표시 이름 수정, 데모 모드 허용. CW는 그 기기의 대상자에 배정되어 있어야 하고(404 `RESOURCE_NOT_FOUND`(없는 대상과 같은 응답, 부록 B 27번)), 데모 모드 허용을 보내면 403 `AUTH_ROLE_FORBIDDEN` (v0.19 `[제안]`, 부록 B 356번. 이전에는 AD만. 권한 확대는 **보안 확인 전**) |
| POST | `/devices/{deviceId}/revocation` | AD, CW(배정) | F-DEV-05 | 토큰 폐기. CW는 그 기기의 대상자에 배정되어 있어야 함 (v0.19 `[제안]`, 부록 B 356번. 이전에는 AD만. 권한 확대는 **보안 확인 전**) |
| GET | `/devices/{deviceId}/config` | 기기 | F-DEV-06 | 감지 설정값 |
| GET | `/devices/{deviceId}/shadow-model` | 기기 | F-DET-02, F-DEV-06 | 섀도 낙상 모델을 받을 presigned URL(유효 5분)과 SHA-256. 3-9 끝의 "섀도 모델 받기"를 봄 (v0.19, 부록 B 323번) |
| GET | `/devices/{deviceId}/state` | 기기 | F-DET-07, F-ESC-11 | 현재 사건 모드·송출 지시. 사건 모드에서는 30초마다 부르고 쿼리에 자세 요약(`posture`: `PostureSummary`), 요청 번호(`recheckRequestId`), 순번(`seq`)을 실음. 좌표는 싣지 않음 `[팀장 결정 12/3]` (40번). 응답에 `recoveryPending`(bool. 그 대상자에게 `RECOVERY_PENDING` 사건이 있으면 참) (v0.15 `[제안]`, 부록 B 183번). 응답에 자세 요약에 실을 `recheckRequestId` (v0.15 `[제안]`, 부록 B 208번). 쿼리는 `posture`(`LYING`·`SIT_OR_STAND`·`NOT_VISIBLE`), `recheckRequestId`, `seq`이고 요청 번호를 실으면 순번과 자세 요약도 싣습니다(좌표 칸은 없음, contracts `DeviceStateQuery`). 재확인 중 요청 번호나 순번이 맞지 않으면 409 `RECHECK_DATA_REJECTED`(서버는 새 요청 번호를 냄)이고, 재확인 중인데 요청 번호 없이 온 요약은 오류가 아니라 재확인에 쓰지 않으며 응답의 `recheckRequestId`로 번호를 알려 줍니다. 감지 폰은 그 번호로 한 번 더 보냅니다. 순번은 같은 폰의 좌표와 이어 셉니다. v0.19 `[제안]` (#177) |
| PUT | `/devices/{deviceId}/calibration` | 기기 | F-DEV-03 | 바닥 기준선 저장 |
| POST | `/devices/{deviceId}/events` | 기기 | F-DET-03~04, F-DET-06, F-DEV-04 | 감지 이벤트, heartbeat, 활동 요약. 도움 요청은 대상자 폰의 `POST /help-requests`로 옮김 |

**`POST /devices` 요청·응답** (v0.19 `[제안]`, 부록 B 301~303번. `packages/contracts/src/devices/index.ts`의 `DeviceRegistrationRequest`·`DeviceRegistrationResponse`와 같음. 구현 PR #518, 계약 PR #519)

- 인증은 없고 등록 코드가 자격입니다. 요청 본문(모르는 필드는 400):
  - `code`: 등록 코드 원문(1~128자).
  - `fcmToken`: `string | null`. FCM 설정이 없는 감지 앱도 등록되도록 `null`을 허용하되 **필드는 빼지 않습니다**. 값이 있으면 1~4096자(빈 문자열은 `null`과 구별되지 않아 거부).
  - `appVersion`: `devices.app_version`에 저장할 앱 버전, `주.부.수`. 이 값은 본문으로 받습니다(12/12 결정. 모든 요청에 `X-App-Version`을 싣는 공통 헤더 규칙은 그대로).
- 응답 201 `data`(6개): `deviceId`, `deviceToken`(기기 토큰. **이 응답에만 한 번** 싣고 다른 응답·로그에는 없음), `location`(위치 라벨 enum), `label`(표시 이름), `recipient`(`name`, `addressRegion` = 읍·면·동까지의 주소), `serverTime`. 응답 헤더는 `cache-control: no-store`입니다.
- `recipient`의 이름·주소는 `DT-030` 설치 확인에서 한 번 보여 주는 용도입니다. 폰에 저장하지 않고 로그에 남기지 않는 방식은 보안 확인 전입니다(부록 B 79번).
- 오류: 이미 쓴 코드 409 `REGISTRATION_CODE_USED`, 만료된 코드 409 `REGISTRATION_CODE_EXPIRED`, **없는(틀린) 코드와 대상자가 지워진 코드도 409 `REGISTRATION_CODE_EXPIRED`**(코드가 있는지 없는지 알려 주지 않으려는 `[제안]`, 부록 B 302번), 형식이 틀린 본문 400 `VALIDATION_FAILED`.

### 2-4. 사건·알림·실시간

| 메서드 | 경로 | 권한 | 기능 | 요약 |
|---|---|---|---|---|
| GET | `/incidents` | 담당자, GD, AD | F-INC-05, F-ADM-02 | 사건 목록 |
| GET | `/incidents/{incidentId}` | 담당자, GD, AD | F-INC-02 | 사건 상세 (역할별 필드). 상세 주소와 전화번호는 진행 중이거나 대응 중(현장 대응·119 신고 뒤 60분, 1·2차 담당자. 연장하면 조치한 본인만 최대 120분)일 때만 넣음 |
| GET | `/incidents/{incidentId}/clips` | 담당자 | F-INC-02 | 직전 10초 좌표 |
| POST | `/incidents/{incidentId}/actions` | 1·2차 | F-INC-03, 08 | 조치 기록. 오탐·현장 대응은 종료 수단(`closeMethod`) 필수 |
| POST | `/incidents/{incidentId}/contact-view-extensions` | 조치한 본인 | F-INC-02 | 조치 뒤 열람 30분 연장(최대 2번). 끝나기 10분 전부터 가능 `[팀장 결정 12/3]` (31번) |
| POST | `/incidents/{incidentId}/state-confirmations` | 1·2차 | F-ESC-10 | "상태 확인됨". 상태를 볼 수 없음을 풂 |
| POST | `/incidents/{incidentId}/close-check-replies` | 알림을 받은 담당자 | F-INC-10 | 닫은 뒤 확인의 답(`CALL_119`·`CONFIRM_FALSE`) |
| POST | `/incidents/{incidentId}/dispatch-checks` | 조치한 본인 | F-INC-11 | 도착 확인의 답(`ARRIVED`·`ON_THE_WAY`·`CANNOT_GO`) |
| POST | `/incidents/{incidentId}/self-check` | 대상자 폰 | F-INC-12 | 본인 확인의 답(`OK`·`HELP`) |
| GET | `/incidents/{incidentId}/emergency-band` | 없음 (`ackToken`) | F-AUTH-04 | 로그인 전 긴급 띠의 가린 이름과 사건 시각. 진행 중일 때만 답함 `[팀장 결정 12/3]` (28번) |
| POST | `/help-requests` | 대상자 폰 | F-DET-05 | 도움 요청. `HELP_REQUEST` 사건을 만들고 119(모의)를 5초 뒤로 예약 |
| POST | `/help-requests/{incidentId}/cancellation` | 대상자 폰 | F-DET-05 | 5초 안의 취소. 사건을 오탐(본인 확인)으로 끝냄 |
| PUT | `/incidents/{incidentId}/outcome` | 1·2차, SW | F-INC-04 | 결과 분류 |
| GET | `/incidents/{incidentId}/timeline` | 담당자, AD | F-INC-06, F-ADM-02 | 사건 타임라인 (8-6) |
| POST | `/incidents/{incidentId}/timeline-notes` | 담당자 | F-INC-06 | 타임라인 메모 |
| POST | `/incidents/{incidentId}/reopenings` | 1·2차 | F-INC-09 | 오탐으로 끝낸 사건 다시 열기 |
| POST | `/incidents/{incidentId}/live-tokens` | 1·2차, GD | F-LIVE-01 | 실시간 열람 토큰 발급 |
| POST | `/incidents/{incidentId}/live-extensions` | 1·2차 | F-LIVE-01 | 열람 시간 연장. 성공 응답에 새 마감 `expiresAt` (v0.15 `[제안]`, 부록 B 209번) |
| GET | `/notifications` | 로그인 (AD는 `status=FAILED` 전체) | F-NTF-04, F-ADM-02 | 내 알림함, 발송 실패 이력. `status`가 없으면 내 알림함(생활지원사·사회복지사·보호자, 커서·최신순, `channel=EMERGENCY\|GENERAL`로 긴급·일반 탭, 발송 실패(`FAILED`)를 뺀 알림(푸시 토큰이 없어 보내지 않아 `QUEUED`로 남은 알림 포함, 부록 B 367번), 배정이 빠진 대상자의 알림은 뺌, 한 줄: 종류·채널·단계·사건·보고서·안부확인·대상자 ID·제목·본문·시각·읽음 여부) `[제안]`. 관리자는 `status=FAILED`만(없으면 403) |
| GET | `/notifications/{notificationId}` | 로그인 | F-NTF-02 | 알림 1건의 문구와 대상. 앱이 푸시를 받은 뒤 조회 |
| POST | `/notifications/{notificationId}/events` | 로그인 또는 확인 토큰 | F-NTF-03 | 도착·열람 보고 |
| GET | `/emergency-calls` | AD | F-ESC-07 | 모의 119 접수 내역 (접수 결과, 정상 회복 알림 포함) |
| POST | `/offline-view-logs` | 담당자 | F-OPS-05, 07 | 서버 없이 본 기록 올리기. `eventId`로 중복을 막고 "늦게 기록됨"으로 남김 `[팀장 결정 12/3]` (23·30번) |
| POST | `/webhooks/livekit` | 없음 (서명 검증) | F-LIVE-05 | LiveKit 입장·퇴장 webhook |

### 2-5. 안부확인·문서·보고서

| 메서드 | 경로 | 권한 | 기능 | 요약 |
|---|---|---|---|---|
| GET | `/visit-log-schema` | 담당자 | F-VLOG-01 | 현재 입력 항목 정의 |
| GET | `/visit-logs` | 담당자, AD | F-VLOG-08 | 안부확인 목록. 항목 종류 `RECORD`·`DOCUMENT` (v0.15 `[제안]`, 부록 B 212번). 쿼리 `status`·`source`·`recipientId`·`from`·`to`(방문일), 취소됨은 `status`로만 `[제안]`. 확인 전이 위, 그 안에서 방문일 최신순. 담당자는 지금 배정된 대상자의 기록만(배정이 풀리면 자신이 쓴 기록도 빠짐) `[제안]`, 04 F-VLOG-08의 "자신이 입력한 기록과 배정된 대상자의 기록"과 다름. 관리자 응답은 메모·체온·혈압 칸이 없음(`VisitLogAdminDetail`). 복약·정서(위기 언급 포함)·식사·음성 이상 등은 남음. 건강 상세 범위는 보안 확인 전 |
| POST | `/visit-logs` | CW | F-VLOG-02, 05 | 안부확인 저장 |
| GET | `/visit-logs/{visitLogId}` | 담당자, AD | F-VLOG-04, 08 | 기록 상세 (추출 결과 포함). 응답에 `myPermissions.canEdit`(작성자 본인이고 그 날짜 일일 리포트가 승인되기 전이면 참) (v0.15 `[제안]`, 부록 B 224번) |
| PATCH | `/visit-logs/{visitLogId}` | CW (작성자) | F-VLOG-02, 04 | 기록 수정 |
| POST | `/visit-logs/{visitLogId}/confirmation` | CW (작성자) | F-VLOG-04 | 추출 결과 확인 완료. 중복이면 본문 `duplicateResolution`으로 다시 보냄 (v0.15 `[제안]`, 부록 B 211번) |
| POST | `/visit-logs/{visitLogId}/cancellation` | CW (작성자) | F-VLOG-02, 04 | 잘못 입력한 기록 취소, 확인 전 추출 결과 버리기 |
| POST | `/visit-logs/{visitLogId}/sensitive-views` | AD | F-VLOG-08 | 민감 항목 펼치기. 본문 `reason` 필수. 가리지 않은 항목을 돌려주고 같은 트랜잭션으로 감사 로그(사유 포함)를 남김. `P1` v0.12 `[제안]` (부록 B 112번. 열람 범위는 보안 확인 전, 16번) |
| POST | `/documents` | CW | F-VLOG-03 | PDF 업로드 (multipart) |
| GET | `/documents/{documentId}` | CW (올린 사람), SW | F-VLOG-03 | 추출 진행 상태 |
| GET | `/reports` | 담당자, GD, AD | F-RPT-04, 09 | 보고서 목록 (역할별 범위) |
| GET | `/reports/{reportId}` | 담당자, GD, AD | F-RPT-04, 09 | 보고서 상세 (역할별 전달본) |
| PATCH | `/reports/{reportId}` | SW | F-RPT-04 | 본문 수정 |
| GET | `/reports/{reportId}/revisions` | SW | F-RPT-04 | 이전 판과 수정 내역 |
| GET | `/reports/{reportId}/previews` | SW | F-RPT-05, 07 | 전달본 미리 보기 (`audience=AGENCY` 또는 `GUARDIAN`) |
| POST | `/reports/{reportId}/approval` | SW | F-RPT-05 | 승인 |
| POST | `/report-approvals` | SW | F-RPT-05 | 일괄 승인 |
| POST | `/reports/{reportId}/rejection` | SW | F-RPT-06 | 반려 |
| POST | `/reports/{reportId}/regeneration` | CW, SW | F-RPT-06, 10 | 보완 완료·다시 생성. 사건 보고서 보완은 본문 `supplement`(`P1`) (v0.15 `[제안]`, 부록 B 226번) |
| GET | `/reports/{reportId}/deliveries` | SW | F-RPT-08 | 전달 현황 |
| POST | `/reports/{reportId}/deliveries` | SW | F-RPT-08 | 실패 건 재전송 (`DELIVERY_FAILED`에서만) |
| POST | `/reports/{reportId}/sensitive-views` | AD | F-RPT-04 | 민감 항목 펼치기. 본문 `reason` 필수. 가리지 않은 항목을 돌려주고 같은 트랜잭션으로 감사 로그(사유 포함)를 남김. `P1` v0.12 `[제안]` (부록 B 112번. 열람 범위는 보안 확인 전, 16번) |
| GET | `/report-deliveries/{deliveryId}/attachment` | SW | F-RPT-08 | 기관에 보낸 PDF 내려받기 |

### 2-6. 관리·운영

| 메서드 | 경로 | 권한 | 기능 | 요약 |
|---|---|---|---|---|
| GET | `/admin/overview` | AD | F-ADM-01 | 시스템 현황 숫자 |
| GET | `/audit-logs` | AD | F-ADM-03 | 감사 로그 |
| GET | `/settings/detection` | AD | F-ADM-04 | 현재 설정값. 감지 값은 고른 낙상 감지 민감도 묶음을 반영한 값 (3-9). v0.19 `[제안]` (부록 B 327번) |
| GET | `/settings/fall-sensitivity` | AD | F-ADM-04 | 낙상 감지 민감도의 지금 묶음과 묶음별 값 (3-12). v0.19 `[제안]` |
| PUT | `/settings/fall-sensitivity` | AD | F-ADM-04 | 민감도 묶음 바꾸기. 요청 `preset`. 400 `FALL_SENSITIVITY_NOT_ALLOWED` (3-12). v0.19 `[제안]` |
| GET | `/settings/llm-models` | AD | F-ADM-04 | 작업별 LLM 모델 별칭과 허용 목록 (3-10). v0.19 `[제안]` |
| PUT | `/settings/llm-models/{task}` | AD | F-ADM-04 | 작업 하나의 별칭 바꾸기. 요청 `modelAlias`(별칭, `null`이면 처음 값으로). 400 `LLM_MODEL_NOT_ALLOWED` (3-10). v0.19 `[제안]` |
| GET | `/statistics` | SW | F-MON-04 | 사건·응답 통계. 쿼리 `from`(이상)·`to`(미만, 감지 시각, 둘 다 필수). 응답은 사건 수(전체·종류별·결과별·이어 간 사건 수), 오탐률, 응답 시간(발송 → 열람·조치의 건수·평균·중앙값), 단계별 종료(1차·2차·119·진행 중의 건수·비율), 보고서 승인까지 걸린 시간. 모양은 `packages/contracts`의 `StatisticsResponse`(PR #910, 이슈 #190) `[제안]`. 배정 대상자의 사건만, 테스트 사건 제외 |
| POST | `/test-analyses` | AD | F-DET-09 | 검증용 좌표 판정. 요청 `answer`·`imageWidth`·`imageHeight`·`frames`, 응답 `result`·`outcome`·`score`·`features` (3-13). (보안 확인 12/21, 이슈 #195) |
| GET | `/mock-fall-targets` | AD | F-ADM-05 | 모의 낙상 스위치 상태와 고를 수 있는 시뮬레이터 기기 (3-11). v0.19 `[제안]` |
| POST | `/mock-falls` | AD | F-ADM-05 | 모의 낙상 보내기. 요청 `deviceId`, `scenario`(`MockFallScenario`). 201과 만든 사건. 403 `MOCK_FALL_DISABLED`, 409 `MOCK_FALL_DEVICE_NOT_ALLOWED`·`MOCK_FALL_INCIDENT_IN_PROGRESS` (3-11). v0.19 `[제안]` (보안 확인 전) |
| GET | `/health`, `/ready`, `/metrics`, `/api/docs` | 없음 (접두사 없음) | F-OPS-01, 02 | 상태 확인, 지표, API 문서 |

### 2-7. 보고서 챗봇

| 메서드 | 경로 | 권한 | 기능 | 요약 |
|---|---|---|---|---|
| POST | `/chat/questions` | 담당자, GD | F-CHAT-02, 03 | 보고서 질문. 요청 `question`(500자), 선택 `recipientId` 또는 `reportId`. 응답은 8-8. 429 `CHAT_RATE_LIMITED`, 503 `CHAT_BUSY` |

- 낙상 판단 보조(F-AI)는 앱 API가 없습니다. 학습·섀도 판정은 인프라의 Python Job이 DB 뷰와 테이블로 하고(7장 4-9), 결과는 운영용 Grafana에서 봅니다. `[제안]` (MLOps 공유 2장)

## 3. 핵심 API 예시

값은 모두 가상입니다. `traceId`는 생략했습니다.

### 3-1. 낙상 이벤트 전송 `POST /devices/{deviceId}/events`

```json
{
  "eventId": "6f1c2c0e-2a54-4f5e-9d0a-3d1f0a7b9c11",
  "type": "FALL_DETECTED",
  "occurredAt": "2026-12-08T14:32:10+09:00",
  "sentAt": "2026-12-08T14:32:42+09:00",
  "configVersion": "3f9a1c0b7e42",
  "payload": {
    "confirmedAt": "2026-12-08T14:32:41+09:00",
    "score": 82,
    "features": {
      "hipDropSpeed": 1.8,
      "torsoAngleChangeDeg": 78,
      "torsoAngleChangeSec": 0.6,
      "boxRatioFlipped": true,
      "stillSec": 31
    },
    "shadowModel": { "version": "3f9c0a1b7d2e", "score": 0.87 },
    "clip": {
      "fps": 15,
      "startAt": "2026-12-08T14:32:00+09:00",
      "frames": [ { "t": 0, "posture": "STANDING", "lm": [[0.51, 0.22, 0.98]] } ]
    }
  }
}
```

응답 `201`

```json
{ "data": { "incidentId": "b0a7…", "merged": false, "incidentMode": true }, "meta": { "serverTime": "2026-12-08T14:32:43+09:00" } }
```

- `lm`은 MediaPipe Pose의 33개 관절을 정해진 순서로 담습니다. 각 관절은 `[x, y, 신뢰도]`이고 좌표 범위는 0~1입니다. 클립(`clip`)은 형식 버전 2부터 관절이 `[x, y, z, 신뢰도]`입니다. z는 MediaPipe 값 그대로이고 0~1 범위가 아니며 음수일 수 있습니다(x·y·신뢰도는 0~1). 클립의 `schemaVersion`이 없거나 1이면 `[x, y, 신뢰도]`로 읽고 서버는 계속 받습니다. 실시간 좌표(5장 `SKELETON_FRAME`)는 `[x, y, 신뢰도]` 그대로이고 z를 싣지 않습니다. v0.19 (부록 B 348번) 순서와 형식은 `packages/contracts/messages/skeleton.ts`에 한 번만 정의합니다. `[확정]` (규약 8)
- `t`는 `startAt`에서 지난 시간(밀리초)입니다.
- `shadowModel`은 감지 앱의 섀도 낙상 모델 결과이고 선택 필드입니다. `version`(문자열 또는 `null`)과 `score`(0~1 또는 `null`)를 담습니다. 모델을 못 돌렸으면 `{ "version": "3f9c0a1b7d2e", "score": null }`, 앱에 모델이 없으면 둘 다 `null`입니다. 기록용이고 경보·의심 점수(`score`)·119·서버 재계산에 쓰지 않습니다(F-DET-02). 형식이 어긋나면 서버는 이 필드만 버립니다. `[제안]` (부록 B 319번)
- 같은 `eventId`를 다시 보내면 `200`과 처음 응답을 그대로 줍니다.
- `sentAt`은 감지 폰이 보낸 때의 자기 시각입니다. 서버는 `sentAt`과 `payload.confirmedAt`의 차이로 얼마나 늦게 왔는지 셉니다. 같은 시계끼리의 차이라 시계가 틀려도 맞습니다. 미래 시각이어도 거부하지 않고, 사건 시각은 서버가 받은 시각입니다. 발생한 지 24시간이 넘으면 409 `EVENT_TOO_OLD`입니다. `[팀장 결정 12/3]` (회의1202 27·34번. contracts 변경은 팀원 승인 필요)
- 쌓였다가 늦게 온 기록도 같은 경로로 받습니다. 재확인 좌표는 이 경로로 받지 않습니다(5장 `SKELETON_FRAME`). 두 자료를 섞지 않기 위해서입니다. `[팀장 결정 12/3]` (27번)

같은 경로로 보내는 다른 이벤트의 `payload`

| `type` | `payload` |
|---|---|
| `LYING_DETECTED` | `rule`(`FLOOR`·`NON_BEDROOM`·`DAYTIME`·`SLEEP_BEDROOM`·`AFTER_RECOVERY`), `lyingSince`, `stillSec`, `clip`(판정 직전 10초 좌표, 낙상과 같은 형식) |
| `HEARTBEAT` | `batteryPct`, `isCharging`, `temperatureC`, `appVersion`, `actualFps`, `isCameraOk`, `isWsConnected`, `lastMotionAt`, `isTooDark`, `deviceTime`, `pendingEventCount`(못 보낸 기록 수), `fcmToken`(FCM 토큰이 바뀐 때만. v0.14 `[제안]`, 부록 B 134번) |
| `SHADOW_FALL_RECORD` | 기록 전용. `exceededAt`(모델 점수가 기준을 넘은 때의 감지 폰 시각), `shadowModel`(`version` 문자열, `score` 0~1. 둘 다 `null` 없음). 아래 "기록 전용 메시지". v0.19 `[제안]`, 보안 확인 전 (부록 B 320번) |
| `ACTIVITY_BATCH` | `hourStart`, `buckets`(1분 단위 60개: `standingSec`, `sittingSec`, `lyingSec`, `absentSec`, `activityIndex`), `cancelledFallCandidates` |

- `LYING_DETECTED`의 `clip`, 새 `rule` 값, `HEARTBEAT`의 `pendingEventCount`는 `[팀장 결정 12/3]` (확인 5·9, 13·45번)
- `HELP_REQUESTED` 이벤트는 없앴습니다. 도움 요청은 대상자 폰이 `POST /help-requests`로 보냅니다(F-DET-05). `[팀장 결정 12/3]` (확인 7)

**기록 전용 메시지 `SHADOW_FALL_RECORD` (v0.19 `[제안]`, 보안 확인 전, 부록 B 320번):** 규칙이 낙상 후보를 내지 않았는데 섀도 모델 점수가 기준(0.58) 이상일 때 감지 앱이 같은 경로로 보냅니다(F-DET-02). 사건을 만들지 않습니다.

```json
{
  "eventId": "2c7e8b1a-5d3f-4a90-b6e2-9f41c0d8a377",
  "type": "SHADOW_FALL_RECORD",
  "occurredAt": "2026-12-14T03:12:08+09:00",
  "sentAt": "2026-12-14T03:12:09+09:00",
  "configVersion": "3f9a1c0b7e42",
  "payload": {
    "exceededAt": "2026-12-14T03:12:08+09:00",
    "shadowModel": { "version": "3f9c0a1b7d2e", "score": 0.71 }
  }
}
```

응답 `201` `{ "data": { "recorded": true }, "meta": { "serverTime": "…" } }`. 같은 `eventId`를 다시 보내면 `200`과 처음 응답을 그대로 줍니다.

- 실리는 것은 점수(`shadowModel.score`), 시각(`exceededAt`. `occurredAt`도 같은 때), 모델 버전(`shadowModel.version`)과 공통 봉투(`eventId`, `sentAt`, `configVersion`)뿐입니다. **좌표 클립(`clip`), 특징값(`features`), 의심 점수(`score`)는 싣지 않습니다**(개인정보·전송량). 실려 와도 서버는 읽지도 저장하지도 않고 버립니다(contracts가 파싱할 때 버림). 점수 없는 메시지, 모델 버전이 없는 메시지, 점수가 0~1 밖인 메시지는 400 `VALIDATION_FAILED`입니다.
- 시각의 구분은 다른 감지 이벤트와 같습니다. `exceededAt`은 감지 폰의 자기 시각이고, 서버는 `sentAt`과의 차이로 늦음을 세며, 서버가 받은 시각을 따로 기록합니다. 서버 시각으로 앞서도 거부하지 않습니다.
- 서버 검사 `[제안]`: 기기 토큰 유효·기기 `ACTIVE`(아니면 401), 형식(400), 같은 이벤트 ID(200). 발생한 지 24시간이 넘으면 409 `EVENT_TOO_OLD`로 받지 않습니다(보안 이벤트는 남기지 않음. 사건이 없는 기록용 값이라 받지 않아도 잃는 낙상 기록이 없고, 기기 시계 오류 같은 흔한 경우가 보안 이벤트를 채우지 않게 하기 위해서). 대상자가 `ACTIVE`가 아니면 409 `RECIPIENT_NOT_ACTIVE`로 받지 않습니다(다른 감지 이벤트와 같음). 감지 앱은 400·409를 받은 기록은 다시 보내지 않습니다(F-DET-03).
- 서버가 하지 않는 것: **사건을 만들지 않고, 기존 사건에 합치지 않고, 알림·체인·119·`incident_devices`에 쓰지 않고, 서버 재계산(`verification`)을 하지 않습니다.** 저장만 합니다(7장 4-3 `shadow_fall_records`, 7장 6 보존 30일).
- **서버 엔드포인트 `[제안]`:** 지금의 `POST /devices/{deviceId}/events`에 새 `type`으로 받습니다(감지 앱이 기기 토큰, 재시도 규칙을 그대로 씀). 따로 경로를 두지 않습니다. 서버의 같은 경로 코드(`device-events`)가 새 형식을 받아 저장하는 구현은 따로 이슈입니다. 그 전에는 서버가 이 형식을 읽고 `503 SERVICE_NOT_READY`로 돌려보내므로, 감지 앱(#596)은 서버가 받기 전에 이 메시지를 보내지 않습니다.
- 보내는 간격 제한(같은 기기 300초, 하루 20건, 한국 시간 0시 기준), 기준값과 설정 키는 3장 F-DET-02입니다. `[제안]`

### 3-2. 조치 기록 `POST /incidents/{incidentId}/actions`

```json
{ "clientRequestId": "0d5a…", "actionType": "ON_SITE", "closeMethod": "VISIT", "memo": "전화 통화 후 방문 중" }
```

응답 `200`

```json
{
  "data": {
    "incidentId": "b0a7…",
    "status": "RESOLVED",
    "action": { "id": "9c21…", "actionType": "ON_SITE", "actedBy": "u-12…", "actedAt": "2026-12-08T14:33:50+09:00" }
  }
}
```

이미 끝난 사건이면 `409`

```json
{ "error": { "code": "INCIDENT_ALREADY_CLOSED", "message": "이미 종료된 사건입니다.", "details": { "status": "RESOLVED" } } }
```

- `closeMethod`(`CloseMethod`)는 오탐과 현장 대응에서 반드시 넣습니다. 없으면 400 `VALIDATION_FAILED`입니다. 119 신고는 서버가 `CALL_119`로 정합니다. `[팀장 결정 12/3]` (회의1202 37번)
- `actionType`이 `ESCALATE_CHAIN`(F-INC-08 "낙상 체인으로 전환")이면 `closeMethod`를 보내지 않고(보내면 400), 사건을 끝내지 않습니다. 응답의 `status`는 지금 상태 그대로이고, 누움 확인(`CONFIRM_ONLY`)의 1·2차 단계 사건에서만 받습니다. 낙상 체인 사건에는 403 `INCIDENT_ACTION_NOT_ALLOWED`, 끝난 사건에는 409입니다. 사건 상세의 `action`(조치 결과)에는 나타나지 않습니다. (이슈 #176)

### 3-3. 도착·열람 보고 `POST /notifications/{notificationId}/events`

```json
{ "status": "DELIVERED", "occurredAt": "2026-12-08T14:32:44+09:00", "ackToken": "k3…" }
```

응답 `200`

```json
{ "data": { "notificationId": "n-51…", "status": "DELIVERED", "incident": { "id": "b0a7…", "isActive": true } } }
```

- `incident.isActive`가 `false`이면 앱은 알림을 띄우지 않습니다. 응답을 받지 못하면 띄웁니다(F-NTF-02). `[제안]`
- `status`는 `DELIVERED` 또는 `READ`만 받습니다. `ACTED`는 조치 API가 기록합니다.
- 로그인 토큰이 있으면 `ackToken`을 생략합니다. `ackToken`만으로는 `DELIVERED`만 보고할 수 있습니다. `[제안]`
- 같은 `ackToken`으로 로그인 전 긴급 띠(`GET /incidents/{incidentId}/emergency-band`)를 조회합니다. 응답은 가린 이름(`maskedName`, 예: "김○순")과 사건 시각(`detectedAt`)뿐이고, 사건이 끝났으면 409 `INCIDENT_ALREADY_CLOSED`입니다. `[팀장 결정 12/3]` (28번, 보안 확인 전)
- 긴급 띠 조회(`GET`)는 `ackToken`을 요청 헤더 `X-Ack-Token`에 싣고, 주소와 쿼리에는 싣지 않습니다. v0.15 `[제안]` (부록 B 190번, 보안 확인 전)

### 3-4. 사건 상세 `GET /incidents/{incidentId}` (담당자)

```json
{
  "data": {
    "id": "b0a7…",
    "displayNo": "FALL-20261208-0003",
    "type": "FALL",
    "status": "NOTIFYING_1ST",
    "escalationMode": "CHAIN",
    "isTest": false,
    "detectedAt": "2026-12-08T14:32:10+09:00",
    "recipient": { "id": "r-01…", "name": "가상대상자01", "age": 84, "gender": "F", "addressRegion": "가상동", "addressDetail": "가상로 1, 101호", "phone": "010-0000-0000" },
    "cameras": [ { "deviceId": "d-01…", "label": "거실", "location": "LIVING_ROOM" } ],
    "detection": { "score": 82, "verification": "OK", "features": { "hipDropSpeed": 1.8, "torsoAngleChangeDeg": 78 } },
    "chain": { "step": 1, "timer": "READ", "dueAt": "2026-12-08T14:33:44+09:00", "recheckResult": null, "observation": { "isRealtimeOk": true, "postureSummary": null } },
    "guardian": { "isAlertEnabled": true, "readAt": null },
    "live": { "expiresAt": "2026-12-08T14:42:44+09:00", "isVideoAvailable": true },
    "action": null,
    "outcome": null,
    "close": null,
    "emergencyCall": null,
    "lateBySec": null,
    "resumedAt": null,
    "recovery": null,
    "myNotification": { "id": "n-51…", "step": 1 },
    "myPermissions": { "canAct": true, "canExtendLive": true, "view": "RESPONSE", "contactViewUntil": null, "canExtendContactView": false, "call119Until": null }
  }
}
```

- 보호자가 부르면 `recipient`는 이름만, `detection`·`chain.dueAt`·`cameras`는 빠지고 대응 현황 요약만 옵니다.
- `addressDetail`과 `phone`은 사건이 진행 중이고 호출자가 배정된 담당자일 때 채웁니다. 현장 대응·119 신고로 끝난 사건은 `incident.contact_view_after_close_min`(60분) 동안 1·2차 담당자에게 계속 채웁니다. 조치한 본인이 연장하면(`incident.contact_view_extend_min` 30분씩 최대 2번) 연장한 시간에는 본인에게만 채웁니다. 그 밖에는 두 필드를 응답에 넣지 않습니다. 조회는 감사 로그에 남고, 감사 로그 저장이 실패해도 권한 검사를 통과했으면 비상 기록을 남기고 채웁니다(F-OPS-05). 주소를 풀지 못하면 `addressDetail`을 `null`로 두고 `addressError`를 참으로 줍니다. 연장과 비상 기록은 `[팀장 결정 12/3]` (30·31·53번)
- `recovery`는 `status`가 `RECOVERY_PENDING`일 때만 `{ "by", "at" }`이고 그 밖에는 `null`입니다. `by`는 담당자의 "상태 확인됨"(F-ESC-10)이면 `STAFF_CONFIRMED`, 움직임이 다시 확인된 회복(F-ESC-05)이면 `MOVEMENT`이고, `at`은 회복 확인 대기가 된 시각입니다. `ST-020`의 띠 문구를 나누는 데 씁니다. `[제안]` (12/22 사용자 결정, 부록 B 378번)
- `chain.timer`는 사건의 다음 동작(`EscalationPhase`)입니다. `chain.observation`은 실시간 좌표가 끊겼는지와 감지 폰이 보낸 자세 요약입니다. 화면은 "실시간 연결 끊김. 감지 폰 보고: 누워 있음"을 보여 줍니다(F-ESC-11). `[팀장 결정 12/3]` (40번)
- `close`는 끝난 사건의 종료 수단(`closeMethod`), 끝낸 사람, 이어진 새 사건 번호(`linkedIncidentId`)입니다. `myPermissions.canExtendContactView`는 끝나기 10분 전부터 조치한 본인에게만 참입니다. `[제안]`
- `emergencyCall`은 119(모의) 접수 기록입니다(`trigger`, `isAccepted`, `acceptedAt`). 접수 기록이 없으면 `null`입니다. 화면은 `isAccepted`가 참일 때만 "119에 자동 신고했습니다(모의)"를 보여 줍니다. `lateBySec`은 늦게 온 기록일 때만(`incidents.late_by_sec`), `resumedAt`은 복구 뒤 이어 간 사건일 때만(`incident_events`의 `RESUMED` 시각) 값이 있고 그 밖에는 `null`입니다. `ST-020`의 띠 표시에 씁니다(5장 `ST-020` 상태별 변화). v0.14 `[제안]` (부록 B 141번) 사건이 `RESOLVED` 등으로 끝난 뒤에도 접수 기록이 있으면 그대로 줍니다. `trigger`는 신고 사유(`emergency_calls.trigger`)이고 `MANUAL`은 담당자의 "119 신고", 그 밖은 자동 신고입니다. 사건 목록(`GET /incidents`)의 한 줄에도 `emergencyCall`(`trigger`, `isAccepted`, 없으면 `null`)을 싣습니다. "119에 자동 신고했습니다(모의)"는 자동 신고(`trigger`가 `MANUAL`이 아님)일 때만 보여 줍니다. v0.19(추가) `[제안]` (부록 B 276번) 사건 목록의 한 줄에는 `closeMethod`(`CloseMethod`, 끝나지 않았으면 `null`)도 싣습니다. 사건 상세 `close.closeMethod`와 같은 값이고, `ST-030`이 새 사건으로 이어져 끝난 사건(`NEW_INCIDENT`)을 구분하는 데 씁니다. v0.19(추가) `[제안]` (부록 B 357번)
- `cameras[].isTracking`(bool)은 지금 그 카메라에 좌표가 잡히는지입니다(F-INC-02 2번). v0.15 `[제안]` (부록 B 197번)
- `assignees`는 1·2차 담당자의 이름입니다(`[{ order, name }]`, `order`는 1이나 2). 1·2차가 아닌 배정 담당자도 누가 1·2차인지 볼 수 있게 줍니다(F-INC-02). v0.15 `[제안]` (부록 B 198번)
- `lying`은 누움 사건의 누움 기준과 시작 시각입니다(`{ rule, since }`). 값은 `incidents.features`(JSON)의 `lyingRule`·`lyingSince`·`stillSec`에서 읽습니다(F-DET-04, 5장 `ST-020`). v0.15 `[제안]` (부록 B 206번)
- `report`는 그 사건의 사건 보고서(`{ id, status }`)이고, 없으면 `null`입니다. 앱은 `report`가 있을 때만 "사건 보고서 보기"를 보이고, 사회복지사이고 `status`가 `PENDING_REVIEW`이면 `SW-031`, 아니면 `ST-060`을 엽니다(5장 `ST-031` 요소 7). v0.15 `[제안]` (부록 B 231번)
- `myNotification`은 이 사건에서 호출한 담당자 본인에게 간 체인 알림(`step`이 1이나 2) 가운데 가장 최근 것의 `id`와 `step`이고, 받은 알림이 없으면 `null`입니다. 푸시 없이 앱 안에서 사건을 연 담당자도 `ST-020`에서 이 `id`로 열람(`READ`)을 보고합니다(F-NTF-03). 푸시로 받은 알림 ID가 있으면 앱은 그 값을 먼저 씁니다. `ST-020`이 떠 있는 동안 다시 받은 상세의 `myNotification.id`가 바뀌면(예: 단계가 2차로 넘어감) 앱은 새 ID로 `READ`를 한 번 보냅니다. 이 API는 배정된 담당자만 부르므로 보호자·관리자는 받지 않습니다. 사건 상세를 부른 것만으로는 `READ`가 기록되지 않고, 기록은 앱의 보고로만 합니다. v0.19(추가) `[제안]` (부록 B 274번)
- `myPermissions.view`가 `RESPONSE`이면 앱이 `ST-020`을, `RECORD`이면 `ST-031`을 엽니다. 대응 중일 때는 `contactViewUntil`에 주소가 보이는 마지막 시각을 줍니다. 앱은 이 시각이 지나면 `ST-031`로 바꿉니다. 판단은 서버가 하고 앱의 시계는 화면을 바꾸는 데만 씁니다. `[확정]` 60분과 화면 단위(회의1201), 필드 이름은 `[제안]`
- `myPermissions.call119Until`은 다른 담당자가 오탐으로 끝낸 사건에서 1·2차 담당자(오탐을 누른 본인은 빼고)의 119 신고를 받는 마지막 시각(오탐 조치 시각 + `incident.reopen_window_min`)입니다. 그 밖에는 `null`입니다. 이때 `view`는 `RECORD`이고 `canAct`는 참이며, 앱은 `ST-031`에 "119 신고" 하나를 둡니다. 시각이 지나면 `canAct`는 거짓, `call119Until`은 `null`입니다. v0.19(추가) `[제안]` (풀스택 결정 2026-12-07, 부록 B 273번)

### 3-5. 실시간 열람 토큰 `POST /incidents/{incidentId}/live-tokens`

```json
{
  "data": {
    "expiresAt": "2026-12-08T14:42:44+09:00",
    "skeleton": { "wsTicket": "t-8f…" },
    "video": { "url": "wss://media.example.test", "roomName": "incident-b0a7…", "token": "…" }
  }
}
```

- 영상에 동의하지 않은 대상자이거나 영상 기능이 꺼져 있으면 `video`는 `null`입니다. 오류가 아니라 200으로 답하고 `skeleton`은 그대로 줍니다. 서버는 발급할 때마다 지금의 동의 상태를 확인하고, 동의하지 않았으면 영상 토큰을 만들지 않습니다(1장 7 S7). 1장 9에 있던 403 `LIVE_CONSENT_REQUIRED`는 v0.17에서 뺐습니다. v0.17 `[제안]` (부록 B 247번, 보안 확인 12/9)
- `wsTicket`은 1회용이며 60초 안에 써야 합니다. `[제안]`

### 3-6. 안부확인 저장 `POST /visit-logs`

```json
{
  "recipientId": "r-01…",
  "schemaVersion": "0.1-draft",
  "visitDate": "2026-12-01",
  "startTime": "10:05",
  "endTime": "10:40",
  "serviceType": "VISIT",
  "health": "GOOD",
  "mealStatus": "CONFIRMED",
  "mealCount": 2,
  "medication": "TAKEN",
  "emotion": "STABLE",
  "specialNote": "NONE",
  "memo": "아침과 점심을 드셨고 약도 드신 것을 약통으로 확인함.",
  "temperatureC": 36.4,
  "systolicBp": 124,
  "diastolicBp": 78,
  "fallRiskEnv": "OK",
  "fireHeating": "OK",
  "cameraStatus": "OK",
  "callResult": null,
  "missedCallCount": null,
  "voiceAbnormality": null,
  "duplicateResolution": null
}
```

- 중복이면 `409 VISIT_LOG_DUPLICATE`와 `details.existingVisitLogId`가 옵니다. 다시 보낼 때 `duplicateResolution`에 `KEEP_EXISTING`·`REPLACE`·`KEEP_BOTH` 중 하나를 넣습니다.
- 빈 값은 필드를 빼지 않고 `null`로 보냅니다. `[확정]` (규약 5-4)

### 3-7. PDF 업로드 `POST /documents`와 진행 조회

업로드 응답 `202`

```json
{ "data": { "documentId": "doc-3a…", "status": "EXTRACTING" } }
```

`GET /documents/{documentId}` 응답 (추출 완료 후)

```json
{
  "data": {
    "documentId": "doc-3a…",
    "status": "EXTRACTED",
    "visitLogId": "v-77…",
    "extractedText": "대상자 번호: TEST-S09 …",
    "review": {
      "missing": ["endTime", "health"],
      "ambiguous": [ { "field": "mealStatus", "evidence": "대충 드신 듯 / 언제 드셨는지는 알 수 없음" } ]
    }
  }
}
```

- `review.isRecipientCodeMismatch`(bool)는 문서 속 대상자 번호가 선택한 대상자와 다른지입니다. `GET /documents/{documentId}`와 `GET /visit-logs/{visitLogId}` 응답에 싣고, `CW-031`이 이 값으로 경고를 보여 줍니다(F-VLOG-03). v0.15 `[제안]` (부록 B 223번)

### 3-8. 일괄 승인 `POST /report-approvals`

```json
{ "reportIds": ["rp-01…", "rp-02…", "rp-03…"] }
```

응답 `200`

```json
{
  "data": {
    "results": [
      { "reportId": "rp-01…", "status": "APPROVED" },
      { "reportId": "rp-02…", "status": "APPROVED" },
      { "reportId": "rp-03…", "error": { "code": "REPORT_HAS_ANOMALY", "message": "이상 소견이 있어 개별 검토가 필요합니다." } }
    ]
  }
}
```

### 3-9. 감지 설정 `GET /devices/{deviceId}/config`

```json
{
  "data": {
    "configVersion": "3f9a1c0b7e42",
    "profile": "operation",
    "device": { "location": "LIVING_ROOM", "label": "거실", "floorLineY": 0.82, "isDemoModeAllowed": false },
    "recipient": { "status": "ACTIVE", "sleepStart": "22:00", "sleepEnd": "06:00", "isLiveVideoConsented": true },
    "detection": { "inferenceFps": 15, "fall": { "scoreThreshold": 70, "stillConfirmSec": 30, "requireLying": true }, "lying": { "torsoAngleDeg": 60, "floorStillMin": 5, "sleepStillMin": 120, "afterRecoveryStillMin": 5 } }
  },
  "meta": { "serverTime": "2026-12-08T09:00:00+09:00" }
}
```

- 응답에 대상자 이름·주소를 넣지 않습니다.
- **대상자 운영 상태 (v0.19 추가, 부록 B 356번) `[제안]`:** `recipient.status`(`RecipientStatus`)를 더합니다. 감지 앱은 `ACTIVE`가 아니면 `DT-040`에 "운영 준비 중"을 보여 줍니다(2장 F-DEV-06 2번). 이 칸이 없는 응답(이 칸을 주기 전의 서버)은 `ACTIVE`로 읽습니다.
- **낙상 감지 민감도 (v0.19 추가, 부록 B 327번) `[제안]`:** `detection`은 파일 값(`common` + `profile`)에서 낙상 판정 여섯 키(`fall.hip_drop_window_sec`, `fall.hip_drop_ratio`, `fall.torso_change_window_sec`, `fall.torso_change_deg`, `fall.still_after_lying_sec`, `alert.still_confirm_sec`)와 `fall.require_lying`을 관리자가 고른 묶음(2장 F-ADM-04)의 값으로 바꾼 값입니다. 프로필과 상관없이 묶음이 이깁니다. 서버는 응답을 만들 때마다 저장된 묶음을 읽습니다.
  - `detection.fall.requireLying`(불리언)을 더합니다. `false`이면 누움 조건 없이 무동작 확인으로 갑니다(3장 F-DET-02). 감지 앱은 이 칸이 없는 응답(이 칸을 주기 전의 서버)을 `true`로 읽습니다.
- **낙상 클립 뒤 길이 (v0.19 추가, 부록 B 344번) `[제안]`:** `detection.fall.clipAfterSec`(0 이상 정수, `fall.clip_after_sec`)을 더합니다. 감지 앱은 이 칸이 없는 응답을 0(직전만 담던 동작)으로 읽습니다. 서버는 보관된 옛 설정 버전에 이 키가 없으면 0으로 읽어 옛 감지 앱의 직전 10초 클립을 검사합니다.
  - `configVersion`은 이 합친 감지 값으로 만든 해시(SHA-256 앞 12자, 16진수 소문자)입니다(#626 규칙 그대로). 묶음을 바꾸면 버전이 바뀌고, 서버는 그 버전을 `detection_config_versions`에 남깁니다. 낙상 이벤트의 재계산은 보관한 어느 버전이든 찾습니다(3장 F-DET-03 4번).
- **영상 송출 화질 (v0.19 추가, 부록 B 365번) `[제안]`:** `detection.live`에 `videoWidth`·`videoHeight`·`videoFps`(양의 정수, `live.video_width`·`live.video_height`·`live.video_fps`)를 더합니다. 감지 앱은 영상을 보낼 때(3장 F-LIVE-03) 이 값을 쓰고, 칸이 없는 응답(이 칸을 주기 전의 서버)은 640·480·15로 읽습니다. 값을 바꾸면 `configVersion`도 바뀝니다.
- **느려짐 뒤 송출 재개 지연 (v0.19 추가, 부록 B 366번) `[제안]`:** `detection.live.streamResumeHoldSec`(양의 정수, `live.stream_resume_hold_sec`, 선택 칸)를 더합니다. 감지 앱은 느려져 멈춘 송출을 풀린 상태가 이 시간(초) 이어진 뒤 다시 보냅니다(3장 F-DET-07). 칸이 없는 응답(이 칸을 주기 전의 서버)이면 느려져도 송출을 멈추지 않습니다.
- `sleepStart`·`sleepEnd`는 한국 시간이고, 감지 폰은 `meta.serverTime`과 자기 시계의 차이를 보정해 판정합니다. `[팀장 결정 12/3]` (확인 14, 48번)
- **섀도 모델 칸 (v0.19, 부록 B 323번):** `detection.shadow.modelSha256`은 감지 앱이 써야 할 섀도 낙상 모델 파일의 SHA-256(16진수 소문자 64자)입니다. `config/detection.yaml`의 `shadow.model_sha256`을 다른 감지 값과 같은 규칙(구역·키를 camelCase로)으로 옮긴 것이고, 모델이 없으면 `null`입니다. 서버는 이 칸을 늘 싣고(값이 없으면 `null`) 감지 앱은 칸이 없는 응답(이 칸을 주기 전의 서버)을 `null`로 읽습니다. 이 값이 바뀌면 감지 앱이 아래 API로 모델을 받습니다(3장 F-DET-02 "모델 파일").

**섀도 모델 받기 `GET /devices/{deviceId}/shadow-model`** (v0.19, 이슈 #651, 12/14 인프라 결정 #634, 부록 B 323번)

```json
{
  "data": {
    "url": "https://<비공개 버킷 presigned URL, 유효 5분>",
    "sha256": "<지금 설정의 shadow.model_sha256, 64자>"
  },
  "meta": { "serverTime": "2026-12-14T09:00:00+09:00" }
}
```

- 인증은 감지 설정 API와 같습니다. 기기 토큰의 서명, 경로의 기기 ID, `devices.token_id`를 확인하고, 폐기된 기기는 거부합니다.
- 서버는 **지금 설정**의 `shadow.model_sha256`으로 비공개 객체 `models/fall-shadow/<sha256>.onnx`의 presigned GET URL(유효 5분)을 만들어 `url`에 싣고, 그 해시를 `sha256`에 싣습니다. 감지 앱은 응답의 `sha256`이 받은 설정의 `modelSha256`과 같을 때만 내려받고, 받은 파일의 해시도 그 값과 같을 때만 바꿉니다. 버킷 이름은 인프라가 #634에서 알려 줄 환경변수에서 읽습니다.
- 응답 헤더는 `cache-control: no-store`입니다. presigned URL, 버킷 이름, 계정 ID는 로그·이슈·PR에 쓰지 않습니다.
- 오류:

  | 상태 | 코드 | 언제 |
  |---|---|---|
  | 401 | `AUTH_TOKEN_INVALID` | 토큰이 없거나 서명이 틀림, 다른 기기의 토큰, `token_id`가 다름(감지 설정 API와 같음) |
  | 401 | `DEVICE_TOKEN_REVOKED` | 폐기된 기기 |
  | 404 | `RESOURCE_NOT_FOUND` `[제안]` | 지금 설정의 `shadow.model_sha256`이 `null`(내려줄 모델이 없음) |

- 서버는 URL을 만들 때 객체가 있는지 보지 않습니다. 객체가 없거나 URL이 만료되면 감지 앱의 내려받기가 실패하고, 감지 앱은 가진 모델을 계속 씁니다(가진 모델이 없으면 점수 `null`). 받기 실패는 규칙 판정과 경보에 영향을 주지 않습니다(3장 F-DET-02).

### 3-10. LLM 모델 별칭 `GET /settings/llm-models` (v0.19)

```json
{
  "data": {
    "allowedModels": ["report", "chat", "ollama"],
    "tasks": [
      { "task": "DOCUMENT_EXTRACT", "modelAlias": "report", "defaultModel": "report", "isDefault": true, "updatedAt": null },
      { "task": "DAILY_REPORT", "modelAlias": "ollama", "defaultModel": "report", "isDefault": false, "updatedAt": "2026-12-12T10:00:00+09:00" },
      { "task": "CHAT", "modelAlias": "chat", "defaultModel": "chat", "isDefault": true, "updatedAt": null }
    ]
  },
  "meta": { "traceId": "…" }
}
```

- `allowedModels`는 `LLM_ALLOWED_MODELS`, 줄마다 `defaultModel`은 그 작업의 처음 값(`CHAT`은 `LLM_CHAT_MODEL`, 나머지는 `LLM_MODEL`)입니다. 위 예시는 로컬 값입니다(운영 허용 목록은 `report`·`chat`). `tasks`는 `LlmTask`의 값마다 한 줄이고, 저장된 값이 없으면 처음 값과 `isDefault: true`입니다.
- 저장된 별칭이 허용 목록에서 빠졌으면 그 줄은 처음 값과 `isDefault: true`로 보여 줍니다(워커가 실제로 부르는 값).
- `PUT /settings/llm-models/{task}`는 요청 `{ "modelAlias": "ollama" }`, 응답은 `tasks`의 한 줄입니다. `modelAlias`가 `null`이면 저장된 값을 지워 처음 값으로 돌립니다. `{task}`가 `LlmTask`가 아니면 400 `VALIDATION_FAILED`입니다.
- 응답에 모델의 주소·키·실제 모델 ID를 넣지 않습니다. v0.19 `[제안]` (부록 B 286번)

### 3-11. 모의 낙상 `GET /mock-fall-targets`, `POST /mock-falls` (v0.19)

관리자 모의 낙상(2장 F-ADM-05)의 API입니다. v0.19 `[제안]` (부록 B 297번. 권한 범위는 보안 확인 전)

```json
// GET /mock-fall-targets
{
  "data": {
    "enabled": true,
    "devices": [
      { "deviceId": "50000000-0000-4000-8000-000000000003", "label": "시뮬레이터", "recipientCode": "TEST-S01", "activeIncidentId": null }
    ]
  },
  "meta": { "traceId": "…" }
}
```

- `enabled`는 환경변수 `MOCK_FALL_ENABLED`가 `true`인지입니다. 거짓이면 `devices`는 빈 배열입니다.
- `devices`는 대상 기기(시뮬레이터 기기, "데모 모드 허용" 켜짐, 기기·대상자 `ACTIVE`)만입니다. `activeIncidentId`는 그 대상자의 끝나지 않은 사건 ID이고 없으면 `null`입니다. 대상자 이름은 넣지 않고 대상자 번호만 넣습니다.

```json
// POST /mock-falls
{ "deviceId": "50000000-0000-4000-8000-000000000003", "scenario": "LYING" }

// 201
{
  "data": { "incidentId": "…", "displayNo": "FALL-20261212-0001", "scenario": "LYING", "status": "NOTIFYING_1ST" },
  "meta": { "traceId": "…" }
}
```

- 서버 처리 순서: 역할 확인(관리자) → 스위치 확인 → 대상 기기 확인 → 끝나지 않은 사건 확인 → 낙상 이벤트를 만들어 기기 이벤트 처리 함수에 넣음 → 사건에 모의 표시 저장 → 감사 로그. 사건 행과 모의 표시는 같은 트랜잭션에서 저장합니다(모의 표시는 기기 이벤트 처리 함수에 서버 안에서만 쓰는 인자로 넘김). 모의 표시 없이 사건만 남으면 실제 낙상처럼 "상태를 볼 수 없음"으로 가기 때문입니다. 추적 ID는 이 요청에서 처음 만들고 사건과 감사 로그에 같은 값을 씁니다.
- `scenario`는 필수이고 `LYING`·`RECOVER`만 받습니다. 다른 값이거나 `deviceId`가 UUID 형식이 아니면 400 `VALIDATION_FAILED`입니다.
- 없는 기기도 대상이 아닌 기기와 같이 409 `MOCK_FALL_DEVICE_NOT_ALLOWED`로 답합니다. 404를 따로 두면 대상 기기 여부가 드러나기 때문입니다.
- `receive()`가 새 사건을 만들지 않고 기존 사건에 병합하면(`merged: true`. 버튼을 두 번 빨리 눌러 두 요청이 모두 끝나지 않은 사건 확인을 통과한 경우) 409 `MOCK_FALL_INCIDENT_IN_PROGRESS`(`details.incidentId`는 병합된 사건)로 답하고, 모의 표시는 쓰지 않으며, 감사 로그는 `FAILURE`입니다. 모의 표시는 새로 만든 사건에만 씁니다. 끝나지 않은 사건 확인은 `receive()`의 대상자 잠금 밖에서 하므로 이 경우가 생길 수 있습니다.
- 응답에 기기 토큰, 토큰 ID, 서명 비밀값, 만든 특징값·좌표를 넣지 않습니다.
- 같은 요청을 두 번 보내면 두 번째는 첫 사건이 끝나지 않았으므로(또는 위의 병합으로) 409 `MOCK_FALL_INCIDENT_IN_PROGRESS`입니다. 따로 중복 방지 키를 두지 않습니다.
- 관리자에게 주는 사건 목록(`GET /incidents`)의 한 줄에 `mockFall`(`{ "scenario": "LYING", "requestedBy": "<관리자 users.id>" }`, 모의 사건이 아니면 `null`)을 더합니다. `AD-060`의 "모의 낙상" 배지에 씁니다. 사건 상세(`GET /incidents/{incidentId}`)는 지금 관리자에게 403이라 싣지 않고, 관리자 사건 상세 API를 열게 되면 상세에도 싣습니다(12/22 사용자 결정, 이슈 #1133). 담당자·보호자 응답에는 넣지 않고, 기존 `isTest`로 "테스트" 배지만 보입니다.

### 3-12. 낙상 감지 민감도 `GET /settings/fall-sensitivity` (v0.19)

```json
{
  "data": {
    "preset": "high",
    "defaultPreset": "normal",
    "isDefault": false,
    "presets": {
      "sit": { "fall": { "hipDropWindowSec": 1.0, "hipDropRatio": 0.2, "torsoChangeWindowSec": 1.5, "torsoChangeDeg": 40, "stillAfterLyingSec": 5, "requireLying": false }, "alert": { "stillConfirmSec": 5 } },
      "high": { "fall": { "hipDropWindowSec": 1.0, "hipDropRatio": 0.2, "torsoChangeWindowSec": 1.5, "torsoChangeDeg": 40, "stillAfterLyingSec": 5, "requireLying": true }, "alert": { "stillConfirmSec": 5 } },
      "normal": { "fall": { "hipDropWindowSec": 0.5, "hipDropRatio": 0.3, "torsoChangeWindowSec": 1.0, "torsoChangeDeg": 50, "stillAfterLyingSec": 30, "requireLying": true }, "alert": { "stillConfirmSec": 30 } },
      "low": { "fall": { "hipDropWindowSec": 0.4, "hipDropRatio": 0.35, "torsoChangeWindowSec": 1.0, "torsoChangeDeg": 60, "stillAfterLyingSec": 60, "requireLying": true }, "alert": { "stillConfirmSec": 60 } }
    },
    "updatedBy": "<관리자 users.id>",
    "updatedAt": "2026-12-15T10:00:00+09:00"
  },
  "meta": { "traceId": "…" }
}
```

- `preset`은 지금 쓰는 묶음(`sit`·`high`·`normal`·`low`), `defaultPreset`은 처음 값(`fall_sensitivity.default_preset`), `isDefault`는 `preset`이 `defaultPreset`과 같은지입니다. 저장된 줄이 없으면 `preset`은 처음 값이고 `updatedBy`·`updatedAt`은 `null`입니다.
- `presets`는 `config/detection.yaml`의 `fall_sensitivity.presets`를 감지 설정(3-9)과 같은 규칙(구역·키를 camelCase로)으로 옮긴 것입니다. 화면 글자("시연(앉아도 감지)" 등)와 설명은 응답에 싣지 않고 화면이 정합니다(5장 9 `AD-080`).
- `updatedBy`는 바꾼 관리자의 사용자 ID만 싣고 이름은 싣지 않습니다.
- `PUT /settings/fall-sensitivity`는 요청 `{ "preset": "sit" }`(`"sit"` | `"high"` | `"normal"` | `"low"`), 응답은 조회와 같습니다. 네 묶음이 아닌 문자열이면 400 `FALL_SENSITIVITY_NOT_ALLOWED`, `preset`이 없거나 문자열이 아니면 400 `VALIDATION_FAILED`, 관리자가 아니면 403 `AUTH_ROLE_FORBIDDEN`입니다.
- 저장은 한 트랜잭션입니다: `fall_sensitivity_settings`의 줄을 쓰고, 새 묶음을 반영한 감지 값과 설정 버전을 `detection_config_versions`에 넣고(이미 있으면 그대로), 감사 로그 `ADMIN_FALL_SENSITIVITY_CHANGED`(`detail`: `previousPreset`, `newPreset`)를 남깁니다. 감지 기기는 다음 설정 받기(`device.config_poll_min`) 뒤부터 새 값을 씁니다.
- `GET`은 `ADMIN_SETTINGS_VIEWED`를 남깁니다(2장 F-OPS-05).
- API 경로, 요청·응답 칸, 오류 코드, 테이블, 감사 로그 이름은 모두 `[제안]`입니다. v0.19 (부록 B 327번)

### 3-13. 검증용 영상 분석 `POST /test-analyses` (이슈 #195)

```json
{
  "answer": "FALL",
  "imageWidth": 640,
  "imageHeight": 480,
  "frames": [{ "t": 0, "lm": [[0.5, 0.5, 0.0, 0.9]] }]
}
```

- `answer`는 `FALL`(낙상)·`DAILY`(일상 동작), `frames[].lm`은 관절 33개 `[x, y, z, 신뢰도]`(3-1과 같은 순서·형식), `t`는 영상 시작에서 지난 밀리초로 앞 프레임보다 커야 합니다. 프레임은 1~3000개이고, 사람이 없는 프레임은 보내지 않고 건너뜁니다. 어긋나면 400 `VALIDATION_FAILED`입니다.
- 응답 `200`의 `data`: `result`(`FALL_DETECTED`·`NOT_DETECTED`), `outcome`(정답과 견준 `TRUE_POSITIVE`·`FALSE_POSITIVE`·`FALSE_NEGATIVE`·`TRUE_NEGATIVE`), `score`·`features`·`confirmedAtMs`(확정하지 않았으면 `null`), `analyzedFrames`.
- 서버는 감지 앱과 같은 판정(F-DET-01·02)을 서버의 지금 감지 설정(관리자가 고른 낙상 감지 민감도 묶음 포함)으로 돌립니다. 사건·알림·119·감사 로그 외의 기록을 만들지 않고 좌표와 결과를 저장하지 않습니다. 관리자(AD)가 아니면 403입니다.
- 원본 영상은 서버로 보내지 않습니다(F-DET-09 1번).
- 좌표 기반 서버 판정은 부록 B 67번(판정을 두 번 구현하지 않음)과 어긋나지만, 보안이 12/21에 "지금 값대로 두고 기기 서명은 `P1` 이후, 화면 재생·가상 카메라는 알고 받아들이는 위험"으로 확정했습니다(보안 확인 12/21, PR #1030 S-6, 12/9 #308 S5 가). 관리자 전용이고 좌표와 결과를 저장하지 않습니다. 요청 크기 상한(프레임 3000개)은 계약의 형식 제한입니다.

## 4. SQS 메시지

공통 봉투(메시지 ID, `type`, `version`, `idempotencyKey`, `traceId`, `incidentId`, `createdAt`, `payload`)는 공통 규약 6-1과 같습니다. `payload`에는 개인정보를 넣지 않고 ID만 넣습니다. `[확정]`

| `type` | 큐 | 발행 | 처리 | 지연 | `payload` | `idempotencyKey` | 표기 |
|---|---|---|---|---|---|---|---|
| `PUSH_SEND` | 긴급 (긴급 채널), 보고서 (일반 채널) | API·워커·DLQ 처리기 (아웃박스) | 워커: FCM 발송 → `SENT`·키 저장 → 삭제 | 없음 | `notificationId`, `step`(1·2·없음), `target`(`ASSIGNEE`·`GUARDIAN`·`GENERAL`) | `PUSH_SEND:{notificationId}` | `[확정]` 종류와 키(`010`), 단계와 수신자 종류를 싣는 것(인프라 요청 3). 필드 이름과 일반 채널의 큐는 `[제안]` |
| `ESCALATION_TIMER` | 긴급 | API·워커·DLQ 처리기·주기 점검 | 워커: 다음 동작 실행 | 설정값 (60초, 30초, 5초, 5분, 10분). SQS 지연은 최대 15분이므로 출동 확인(30분)은 지연 메시지로 두지 않고 주기 점검이 다룸 (SQS 검토 8번) | `step`(1·2), `phase`(`EscalationPhase`), `seq`, `dueAt` | `ESCALATION_TIMER:{incidentId}:{step}:{READ\|ACTION}` | `[확정]` (`010`). 그 밖의 `phase`는 같은 형식 `…:{phase}`로 `[제안]` |
| `INCIDENT_CLOSED` | 긴급 | API·워커 | 워커: 사건 종료 후처리(F-INC-07) | 없음 | `incidentId` | `INCIDENT_CLOSED:{incidentId}` | `[제안]` 추가 |
| `LIVE_ROOM_CLOSE` | 긴급 | API | 워커: 영상 방 닫기 | 10분 | `liveRoomId`, `expectedExpiresAt` | `LIVE_ROOM_CLOSE:{liveRoomId}:{만료 시각}` | `[확정]` 종류, 키는 `[제안]` |
| `LINK_EXPIRE` | 긴급 | API | 워커: 열람 권한 만료, 구독 종료 | 10분 | `liveRoomId`, `expectedExpiresAt` | `LINK_EXPIRE:{liveRoomId}:{만료 시각}` | `[확정]` 종류, 키는 `[제안]` |
| `REPORT_GENERATE` | 보고서 | 정기 작업·API·워커 | 워커: 집계 + LLM 생성 | 없음 | `reportType`, `recipientId`, `date` 또는 `incidentId`, `revision` | `REPORT_GENERATE:DAILY:{recipientId}:{날짜}:{판}` / `REPORT_GENERATE:INCIDENT:{incidentId}:{판}` | `[확정]` 종류, 키는 `[제안]` |
| `REPORT_DELIVER` | 보고서 | API (승인 시) | 워커: 기관·보호자 전달 | 없음 | `reportId` | `REPORT_DELIVER:{reportId}:{회차}` (정정본이 생기면 판을 넣은 `REPORT_DELIVER:{reportId}:{revision}:{회차}`, F-RPT-12, v0.19 `[제안]`, 부록 B 355번) | `[확정]` 종류, 키는 `[제안]` |
| `DOCUMENT_EXTRACT` | 보고서 | API | 워커: PDF 텍스트 → LLM 구조화 | 없음 | `documentId` | `DOCUMENT_EXTRACT:{documentId}` | `[제안]` 추가 |
| `REPORT_REJECTION_ANALYZE` | 보고서 | API (반려 시) | 워커: 누락 항목 정리 | 없음 | `reportId`, `revision` | `REPORT_REJECTION_ANALYZE:{reportId}:{판}` | `[제안]` 추가 |
| `REPORT_INDEX` | 보고서 | API (승인 시), 워커 (보호자 전달 성공 시. F-RPT-08. v0.14에서 발행 주체에 워커를 더함) | 워커: 가명 처리 → 청킹 → 임베딩 → 이전 판 조각 지우고 저장 | 없음 | `reportId`, `revision`, `audience`(`INTERNAL`·`GUARDIAN`), `guardianUserId`(보호자용만) | `REPORT_INDEX:{reportId}:{판}:{audience}:{guardianUserId 또는 -}` | `[제안]` 추가 (v0.13) |

- 중복 방지 키는 처리 전에 확인하고 **처리 성공과 함께** 기록합니다. 키에는 메시지 종류를 넣습니다. `[확정]` (`010` 3절)
- `PUSH_SEND`는 FCM이 요청을 받으면 `SENT` 기록과 중복 방지 키를 트랜잭션 하나로 저장한 뒤 지웁니다. 확인 타이머는 발송 때가 아니라 단계에 들어갈 때 같은 트랜잭션에서 등록합니다(F-ESC-02). `[팀장 결정 12/3]` (18번) 업무 완료는 DB의 조치 기록으로 판단합니다. `[확정]` (`010` 1·2절)
- 발송에 실패한 메시지는 지우지 않고 다시 보이게 해 3번까지 시도한 뒤 DLQ로 보냅니다. DLQ 처리기는 메시지 종류와 단계를 확인합니다(F-ESC-04). `[확정]` (`010` 5절) 다시 보이기까지 1번째 실패 뒤 2초, 2번째 실패 뒤 5초를 쉽니다(이전 0초). 실패 종류와 관계없이 같습니다. `[팀장 결정 12/3]` (SQS 검토 4번, 인프라 확인)
- 다음 동작의 마감 시각이 지난 사건은 주기 점검이 처리합니다(F-ESC-09). 긴급 워커의 점검은 같은 키로 타이머를 다시 발행하고, DLQ 처리기의 점검은 타이머 처리 함수를 직접 실행합니다. `[확정]` (`010` 4절), DLQ 처리기는 `[팀장 결정 12/3]` (16번)
- 늦어진 체인 메시지는 버리지 않고 119 대상에서도 빼지 않습니다. 10분(`alert.stale_message_min`) 넘게 늦은 메시지는 재확인 없이 바로 119로 넘기는 근거로 쓰지 않고, 사건을 복구 뒤 이어 가기(F-ESC-08)로 돌려보냅니다. 기준은 발송 메시지의 `createdAt`, 타이머의 `dueAt`입니다. 보고서 큐의 메시지는 늦어도 그대로 처리합니다. `[팀장 결정 12/3]` (확인 8, 24번. 결정 `009` 변경은 팀원 승인 필요)
- **DLQ 처리기가 넣는 메시지:** 1차 발송이 DLQ에 들어오면 DLQ 처리기가 사건 상태 변경, 2차 알림 기록, 마감 시각, 아웃박스를 한 트랜잭션으로 저장하고 커밋 직후 긴급 큐에 `PUSH_SEND`(`step` 2, `target` `ASSIGNEE`)와 `ESCALATION_TIMER`(`step` 2, `phase` `READ`)를 넣습니다. 중복 방지 키는 긴급 워커가 넘길 때와 같은 형식입니다. 119로 넘길 때의 "119 신고됨" 알림도 같은 경로로 넣습니다. 못 보낸 아웃박스 메시지는 API, 긴급 워커, DLQ 처리기가 각자 다시 보냅니다. `[팀장 결정 12/3]` (19번. contracts 변경은 팀원 승인 필요)
- DB를 볼 수 없으면 119를 보내지 않고 메시지를 DLQ에 남깁니다. 복구 뒤 이어 가기로 처리합니다. `[팀장 결정 12/3]` (21번. `010` 5절 변경은 팀원 승인 필요)
- 큐 이름은 `ai-care-emergency`(긴급)와 `ai-care-report`(보고서)이고 각각 DLQ(`-dlq`)가 있습니다. 가시성 타임아웃은 긴급 30초, 보고서 300초이고, 3번째 수신까지 실패하면 DLQ로 갑니다. `[확정]` (인프라 3.8) 긴급 DLQ의 가시성 타임아웃은 5분, 보존 기간은 큐 4일·DLQ 14일, 긴급 DLQ 경보는 120초입니다. 워커와 DLQ 처리기는 `ReceiveMessage`에 `WaitTimeSeconds=20`을 넣고 HTTP 읽기 타임아웃을 20초보다 길게 둡니다. `[팀장 결정 12/3]` (SQS 검토 3·7·8번, 인프라 확인)
- `PUSH_SEND`의 `step`은 체인의 단계 발송에만 싣습니다: 1차·2차 담당자에게 처음 보내는 알림, 복구 뒤 다시 보내는 단계 알림(36번), 누움 확인 요청의 단계 알림, "상태를 볼 수 없음"과 119 보류, 재확인 위험 지속(자동 신고 조건 아님, 부록 B 277번)의 1·2차 동시 알림(`step` 2). 119 전환 알림, 접수 실패 알림, 종료 알림, 회복·늦게 온 기록·출동 확인·닫은 뒤 확인·본인 확인 알림, 보호자·일반 알림은 `step`이 없습니다(F-ESC-04 8번의 목록과 같게 v0.14에서 고침, 부록 B 170번). DLQ 처리기는 `step`이 있고 `target`이 `ASSIGNEE`인 메시지만 2차 전이·119 전환 대상으로 보되, 119 보류 알림의 발송 실패는 보류 중이든 끝난 뒤든(사건 이력 `CALL_HOLD`의 `detail`에 적은 알림 행 ID로 가림), 그리고 사건이 119 보류(`CALL_HOLD`)일 때 들어온 그 밖의 `step` 2 담당자 발송 실패도 119 전환 근거에서 뺍니다(F-ESC-04, 부록 B 300·305번). 보류를 거친 사건에서 보류가 끝나기 전에 만든 일반 2차 알림의 늦은 실패도 바로 119 전환 근거로 쓰지 않습니다(309번). 보류 알림의 예외 하나(재확인이 조건 미달로 끝난 뒤 전부 실패)는 311번입니다. `[제안]`
- 대상자 폰으로 가는 본인 확인(`SELF_CHECK`)의 `PUSH_SEND`는 `target` `GENERAL`이고 `step`이 없습니다(DLQ에서 단계 전환 없음). 이 아웃박스는 본인 확인(F-INC-12, `P1`)을 만들 때 사건 생성 트랜잭션에 더합니다. v0.15 `[제안]` (부록 B 186번)
- 긴급 큐의 워커는 LLM을 부르지 않습니다. 보고서 큐가 밀려도 긴급 알림은 영향을 받지 않아야 합니다. `[확정]` (`006` 배경)
- `LIVE_ROOM_CLOSE`·`LINK_EXPIRE`는 꺼냈을 때 방의 만료 시각이 `expectedExpiresAt`보다 뒤면(연장됨) 버립니다.

## 5. WebSocket 메시지

- 주소: `wss://<도메인>/api/v1/realtime`. 연결 후 5초 안에 첫 메시지로 `AUTH`를 보내지 않으면 서버가 끊습니다. 토큰을 주소에 넣지 않습니다. `[확정]` 방식(인프라 3.9), 5초는 `[제안]`
- 공통 형식: `{ "type", "ts", "traceId", "payload" }`. `[확정]` (규약 7-1)

| `type` | 방향 | `payload` | 용도 | 표기 |
|---|---|---|---|---|
| `AUTH` | 앱·기기 → 서버 | `token` | 첫 메시지 인증 | `[제안]` 추가 |
| `AUTH_RESULT` | 서버 → 앱·기기 | `isOk`, `reason` | 인증 결과 | `[제안]` 추가 |
| `PING` / `PONG` | 서버 → 기기·앱 / 반대 | 없음 | 연결 확인, 20~30초 | `[확정]` |
| `INCIDENT_MODE_START` | 서버 → 감지 앱 | `incidentId` | 사건 모드 시작 | `[제안]` 추가 |
| `INCIDENT_MODE_STOP` | 서버 → 감지 앱 | `incidentId` | 사건 모드 종료 | `[제안]` 추가 |
| `STREAM_START` | 서버 → 감지 앱 | `roomName`, `url`, `token` | LiveKit 송출 시작 | `[확정]` |
| `STREAM_STOP` | 서버 → 감지 앱 | `roomName` | 송출 중지 | `[확정]` |
| `RECHECK_REQUEST` | 서버 → 감지 앱 | `incidentId`, `recheckRequestId` | 재확인 시작. 이후 좌표와 자세 요약에 요청 번호를 실음 | `[팀장 결정 12/3]` (27번) |
| `SKELETON_FRAME` | 감지 앱 → 서버 → 담당자·보호자 앱 | `incidentId`, `deviceId`, `posture`, `lm`, `recheckRequestId`, `seq` | 사건 모드의 실시간 좌표 | `[확정]` 종류, 용도 확대는 `[제안]`, 요청 번호·순번은 `[팀장 결정 12/3]` (27번) |
| `SUBSCRIBE` / `UNSUBSCRIBE` | 담당자·보호자 앱 → 서버 | `incidentId`, `wsTicket` | 사건 채널 구독 | `[제안]` 추가 |
| `INCIDENT_UPDATED` | 서버 → 담당자·보호자 앱 | `incidentId`, `status`, `step`, `isNew`, `updatedAt` | 화면 갱신, 새 사건 알림 | `[확정]` 종류, `isNew`는 `[제안]` |
| `LIVE_CLOSED` | 서버 → 담당자·보호자 앱 | `incidentId`, `reason`(`TIME_OVER`·`INCIDENT_CLOSED`) | 열람 종료 | `[제안]` 추가 |

- 감지 앱의 WebSocket이 끊겨 있으면 `INCIDENT_MODE_START`와 `STREAM_START`를 FCM 데이터 메시지로도 알립니다. `[확정]` (`006` C3) FCM에는 토큰을 싣지 않고 "지시 확인" 신호만 보내며, 감지 앱이 `GET /devices/{deviceId}/state`로 내용을 받아 옵니다. `[제안]` 보낼 곳은 `devices.fcm_token`입니다. 감지 앱이 `POST /devices`와, 토큰이 바뀐 때의 heartbeat에 `fcmToken`을 싣습니다. 이 토큰은 로그에 남기지 않습니다. v0.14 `[제안]` (부록 B 134번)
- 감지 앱이 다시 연결되면 서버가 현재 상태(사건 모드, 송출 지시)를 다시 보냅니다. `[제안]`
- 서버는 재확인 좌표에서 토큰, 그 사건의 대상자에 연결된 폰인지, 요청 번호, 순번이 그 폰에서 이미 받은 것보다 큰지(카메라별, v0.19 `[제안]`, 부록 B 270번), 받은 시각이 10초 안인지를 모두 봅니다. 하나라도 어긋나면 그 좌표는 판정에 쓰지 않고 "판정 불가"로 둔 뒤 새 좌표를 다시 요청합니다(F-DET-07). `[팀장 결정 12/3]` (27번, 보안 확인 전)
- `INCIDENT_UPDATED`는 구독 없이, `AUTH`를 마친 연결 가운데 그 사건을 볼 권한이 있는 사용자에게 보냅니다. 새 사건은 `isNew`가 참으로 오며, 대시보드 갱신과 긴급 알림 창(`ST-010`)에 씁니다. 받는 사람은 1·2차를 가리지 않으므로(1차 단계의 2차 담당자도 `isNew`를 받음), 담당자 앱은 사건 상세의 `myNotification`이 있을 때(체인 알림을 받은 담당자)만 창과 소리를 내고, 없으면 카드·목록만 갱신합니다. 아직 체인 단계가 없는 새 사건(`chain.step`이 `null`, 재확인 전 늦은 기록)은 예외로 바로 창과 소리를 냅니다. v0.19(추가) `[제안]` (부록 B 281번) `SUBSCRIBE`는 실시간 좌표를 받을 때만 씁니다. 내용에 개인정보를 넣지 않습니다. `[제안]`
- 접근 토큰이 만료되기 전에 앱이 새 토큰으로 `AUTH`를 다시 보냅니다. 만료 뒤 60초 안에 다시 인증하지 않으면 서버가 연결을 끊습니다. `[제안]`

## 6. FCM 데이터 메시지

긴급 푸시는 데이터 메시지로 보내고 앱이 직접 알림을 띄웁니다. `[확정]` (`006` E-4)

| 키 | 내용 | 대상 |
|---|---|---|
| `notificationId` | 알림 ID | 담당자·보호자 앱 |
| `type` | `NotificationType` | 담당자·보호자 앱 |
| `channel` | `EMERGENCY` 또는 `GENERAL` | 담당자·보호자 앱 |
| `ackToken` | 도착 보고용 토큰(그 알림 1건 전용). 로그인 전 긴급 띠 조회에도 씀(3-3) | 담당자·보호자 앱 |
| `incidentId` / `reportId` | 눌렀을 때 열 화면의 대상 | 담당자·보호자 앱 |
| `visitLogId` / `recipientId` | 안부확인·문서·기기 알림을 눌렀을 때 열 화면의 대상 (5장 12). 긴급 푸시에도 `recipientId`를 실어, 서버에 연결되지 않을 때 담당자 폰에 저장한 목록에서 누구인지 찾음 `[팀장 결정 12/3]` (23번, 보안 확인 전) | 담당자 앱 |
| `title`, `body` | 싣지 않음. 앱이 채널별 고정 문구를 띄우고, 이름이 든 문구는 로그인 상태에서 `GET /notifications/{notificationId}`로 조회 | 담당자·보호자 앱 |
| `command` | `CHECK_STATE` | 감지 앱 (WebSocket 보조 전달) |
| `notificationId`, `type`, `channel`, `incidentId` | 본인 확인(`SELF_CHECK`), 회복 통보(`INCIDENT_RECOVERED`. v0.17, 부록 B 250번), 카메라 꺼짐 안내 | 대상자 폰 |

- 푸시에는 이름·주소·점수를 싣지 않습니다. 앱은 고정 문구로 알림을 띄우고, 사용자가 열면 로그인 상태에서 문구와 대상을 조회합니다. `[초안 근거]` (보안 SR-17)
- 주소, 건강정보, 의심 점수는 싣지 않습니다.
- 같은 `notificationId`의 메시지가 다시 오면 앱은 알림을 다시 띄우지 않습니다. `[확정]` (`010` 2절)
- 긴급 푸시는 `android.ttl`을 `alert.push_ttl_sec`(60초)로 둡니다. `[확정]` 짧게 잡기(인프라 요청 5), 60초(회의1201) "지연된 사건" 알림과 그 600초 값은 없앴습니다. `[팀장 결정 12/3]` (확인 8)
- 앱은 알림 태그를 사건 ID로 두어 같은 사건의 알림을 하나로 합칩니다. `collapse_key`는 쓰지 않습니다. `[확정]` 합치기(인프라 요청 5), 방식은 `[제안]`
- FCM이 받은 메시지를 서버가 다시 보내지 않습니다. `[확정]` (인프라 요청 5)

## 7. 외부 연동

| 연동 | 쓰는 곳 | 방식 | 로컬 기본값 | 표기 |
|---|---|---|---|---|
| LLM | 워커 (보고서 큐), API (챗봇 질문, F-CHAT-03) | `LLM_BASE_URL`·`LLM_MODEL`, OpenAI 형식. LiteLLM 프록시가 별칭마다 정한 순서로 보냄: `report`(문서 추출·보고서)와 `chat`(챗봇) 모두 GPU(vLLM, 필요할 때만) → Bedrock. 개인 키로 부르는 외부 모델(Gemini 등)은 쓰지 않음. `chat` 별칭은 인프라 확인 전(`infra/SPEC-llm.md`에 아직 없음). 요청의 `model`은 관리자가 작업마다 고른 별칭(F-ADM-04, v0.19 `[제안]`, 부록 B 290·350번) | `LLM_PROVIDER=mock`, 로컬 Ollama, 또는 로컬 LiteLLM(`infra/local`, 부록 B 289번) | `[확정]` `002`. 경로별 별칭과 순서는 `[제안]` (부록 B 290번) |
| FCM | 워커 | FCM HTTP v1, 서비스 계정 키는 비밀값으로 주입. 요청 제한시간 5초 | 콘솔 로그(가짜 구현) | `[확정]` `006` B, 인프라 요청 6 |
| SQS | API·워커·DLQ 처리기 | Standard 큐 2개 + 큐별 DLQ. AWS SDK 기본 자격 증명 | LocalStack 등 | `[확정]` `006` A |
| Redis | API | 최신 좌표 보관, 여러 API 서버 사이 전달(pub/sub) | Docker Compose | `[확정]` 인프라 3.9 |
| S3 | API·워커 | `data` 버킷. API 경유 업로드·다운로드 | 로컬 대체 저장소 | `[확정]` 인프라 3.10 |
| 임베딩 | 워커 (보고서 색인), API (질문 검색) | LiteLLM을 거쳐 Bedrock Titan Text Embeddings V2(1024차원). 모델 이름은 `EMBEDDING_MODEL` | `EMBEDDING_PROVIDER=mock` | `[제안]`, 호출 권한은 `[확정]` 인프라 (12/3) |
| MLflow | 인프라 ML Job만 | `ml` 네임스페이스 안의 HTTP. 앱(API·워커)은 부르지 않음 | 없음 | `[초안 근거]` 인프라 ml-filter 3장 |
| LiveKit | API (토큰 발급·방 닫기), 감지 앱(송출), care-app(시청) | 서버 SDK, Android SDK, 웹 SDK | LiveKit 개발 모드 | `[확정]` `006` C |
| 메일 | 워커 (보고서 큐) | SES v2 `SendEmail`(Raw 형식), PDF 첨부. 샌드박스(검증한 팀 테스트 수신자만) | Mailpit | `[확정]` 인프라 요청 4, 인프라 3.11 |
| Discord | 워커·DLQ 처리기 | 웹훅. 수신자는 인프라 | 콘솔 로그 | `[확정]` `006` A7·B4 |
| 모의 119 | 워커·DLQ 처리기·API | Discord 웹훅(119 신고 채널, 운영 채널과 별도). 제한시간 5초, 3번(간격 2초·5초). 형식은 8-7 | 콘솔 로그(가짜 구현) | `[팀장 결정 12/3]` (SQS 검토 5·10번, 인프라 확인). 이전의 별도 서비스 `mock-119`(인프라 3.11·3.12)는 만들지 않음 |

## 8. 구조화 데이터 형식

화면, API, 워커가 같은 구조를 쓰도록 정한 JSON 구조입니다. 모두 `[제안]`이며 `packages/contracts`에 스키마로 옮긴 뒤 기능 개발을 시작합니다. 값은 가상입니다.

### 8-1. 일일 케어 리포트 본문 (`reports.content`)

```json
{
  "header": { "who": "…", "when": "2026-12-07, 가동률 96%", "where": ["거실", "안방"], "what": "…", "how": "카메라 감지 + 전화 안부확인 1회", "why": "정기 안전지원(안부확인)" },
  "summaryLine": { "text": "…", "source": "AI" },
  "overallStatus": { "activity": "NORMAL", "health": "GOOD", "meal": "CONFIRMED", "mealCount": 2, "medication": "TAKEN", "emotion": "STABLE" },
  "activity": {
    "postureMinutes": { "standing": 192, "sitting": 450, "lying": 708, "absent": 90 },
    "byCamera": [ { "deviceId": "d-01…", "label": "거실", "activeMinutes": 480, "uptimePct": 96, "detectableMinutes": 1100 } ],
    "hourly": [ { "hour": 0, "activityIndex": 0.02 } ],
    "baseline": null
  },
  "visitLogs": [ { "visitLogId": "v-77…", "serviceName": "안전지원-안부확인-전화 안부확인", "startTime": "10:02", "endTime": "10:12", "durationMin": 10, "workSummary": { "text": "…", "source": "AI" } } ],
  "anomalies": [ { "code": "MEDICATION_MISSED", "at": "10:02", "refType": "VISIT_LOG", "refId": "v-77…", "text": "…" } ],
  "incidents": [ { "incidentId": "b0a7…", "displayNo": "FALL-20261207-0002", "type": "FALL", "outcome": "FALSE_ALARM", "reportId": null, "detectedAt": "2026-12-07T14:57:00+09:00", "status": "DISMISSED", "handling": "FALSE_ALARM" } ],
  "recommendations": [ { "text": "…", "basis": ["v-77…"] } ],
  "guardian": { "summaryLine": "…", "recommendations": ["…"] }
}
```

- 입력이 없는 항목은 `NO_RECORD`로 채웁니다(화면에는 "기록 없음").
- `activity.postureMinutes`는 그날 활동 요약 묶음이 하나도 없으면 `null`(화면에는 "기록 없음"), 하나라도 있으면 숫자(0 포함)입니다. 이미 저장된 리포트의 숫자 값은 그대로 읽습니다. v0.19 `[제안]` (부록 B 358번)
- `anomalies[].code`는 `INCIDENT_TODAY`, `HEALTH_ABNORMAL`, `MEDICATION_MISSED`, `MEAL_SKIPPED`, `EMOTION_CONCERN`, `CALL_UNANSWERED`, `VOICE_ABNORMAL`, `SPECIAL_NOTE`, `LOW_UPTIME`, `AI_GENERATION_FAILED`, `LYING_DOUBLED`(`P1`)입니다. `activity.baseline`은 `{ days, postureMinutesAvg: { standing, sitting, lying, absent }, lyingRatio }`(`P1`, 없으면 `null`)입니다(F-RPT-01). v0.15 `[제안]` (부록 B 213번)
- `incidents[]`의 `reportId`는 그 사건의 사건 보고서 ID이고, 사건 보고서가 아직 없으면 `null`입니다(사건 보고서 생성 #159 전). `detectedAt`(감지 시각, `+09:00` 오프셋을 붙인 ISO 8601)·`status`(보고서를 만든 때의 사건 상태)·`handling`(처리: `ON_SITE`·`FALSE_ALARM`·`CALL_119_MANUAL`·`CALL_119_NO_RESPONSE`·`CALL_119_UNOBSERVED`·`CALL_119_HELP_REQUEST`·`RECOVERED`·`PENDING`)은 나중에 더한 필드라 그 전에 만든 보고서에는 없습니다. 화면은 없는 칸을 "-"로 보입니다. 처리는 119 접수(`emergency_calls.trigger`) → 마지막 담당자 조치(`incident_actions`) → 상태 `DISMISSED` → 재확인 `RECOVERED`·상태 `RESOLVED` 순으로 고르고 아무것도 없으면 `PENDING`입니다. `anomalies`의 `INCIDENT_TODAY` 문장도 사건마다 한 줄 `14:57 낙상 의심 · 119 신고됨 · 담당자 무응답으로 자동 신고`로 씁니다. 이미 만든 보고서는 다시 만들어야 새 문장이 됩니다. v0.19(추가) `[제안]` (부록 B 282번, 코드 `packages/contracts/src/data/report.ts`·`packages/shared/src/reports/incident-handling.ts`)
- `guardian`은 보호자용으로 따로 생성한 문장입니다(F-RPT-02). 보호자용 전달본은 이 값과 허용 목록의 필드로만 만듭니다.
- 검토 기록(구성 8)은 본문에 넣지 않고 보고서의 검토 컬럼과 판 이력에서 만듭니다.
- 사건 보고서 본문도 같은 방식으로 F-RPT-03의 구성 0~7을 키로 둡니다. 키는 `summary`(0) · `agency`(1) · `recipient`(2) · `environment`(3) · `accident`(4: `accidentTypes`, `place`, `occurredAt`, `cause`, `foundAt`, `foundBy`, `timeline`, `actions`, `plan`, `hospital`, `guardianContactResult`) · `evidence`(5) · `judgement`(6) · `result`(7) · `guardian`(보호자용으로 따로 만든 문장)입니다. v0.15 `[제안]` (부록 B 216번)

### 8-2. LLM 출력

```json
{
  "summaryLine": "…",
  "visitLogSummaries": [ { "visitLogId": "v-77…", "text": "…" } ],
  "anomalyTexts": [ { "code": "MEDICATION_MISSED", "text": "…", "basis": ["v-77…"] } ],
  "recommendations": [ { "text": "…", "basis": ["v-77…"] } ]
}
```

- `basis`의 ID가 입력에 없으면 그 문장을 버립니다. 형식이 맞지 않으면 한 번 더 요청합니다.
- 보호자용 호출의 출력은 `{ "summaryLine": "…", "recommendations": ["…"] }`입니다.

### 8-3. 낙상 특징값 (`features`)

| 필드 | 뜻 |
|---|---|
| `hipDropSpeed` | 엉덩이 중심 하강 속도 (신체 길이/초, 3장 F-DET-01의 계산 기준) |
| `torsoAngleChangeDeg`, `torsoAngleChangeSec` | 몸통 각도가 바뀐 크기와 걸린 시간 |
| `boxRatioFlipped` | 사람 영역 박스가 세로형에서 가로형으로 바뀌었는지 |
| `stillSec` | 누운 뒤 움직임이 적었던 시간 |
| `isSleepHours` | 평소 취침 시간대인지 |

### 8-4. 대시보드 응답 (`GET /recipients?view=dashboard`)

```json
{
  "data": [
    {
      "id": "r-01…", "name": "가상대상자01", "level": "DANGER", "badges": ["INCIDENT_ACTIVE"],
      "lastMotionAt": "2026-12-08T14:31:50+09:00", "hasVisitLogToday": false,
      "devices": { "total": 2, "offline": 0, "tooDark": 0 },
      "activeIncident": { "id": "b0a7…", "type": "FALL", "status": "NOTIFYING_1ST", "nextPhase": "READ" }
    }
  ],
  "meta": { "summary": { "activeIncidents": 1, "lyingChecks": 0, "pendingReports": 4, "offlineDevices": 0 }, "nextCursor": null }
}
```

- `level`은 `DANGER`(위험), `CAUTION`(주의), `NORMAL`(정상)입니다. 판단 규칙은 F-MON-01을 따르고 서버가 계산합니다.
- **준비 중 대상자 (v0.19 추가, 부록 B 356번) `[제안]`:** `status=PREPARING`으로 부르면 항목마다 `activationMissing`(`ActivationMissing` 배열: `ASSIGNMENT`, `COLLECTION_CONSENT`, `HEALTH_CONSENT`, `ONLINE_DEVICE`, `ALERT_UNREACHABLE`)을 싣습니다. 서버가 운영 중 전환 검사(2장 F-RCP-02 7번)와 같은 함수로 계산합니다. 화면은 이 값으로 "남은 조건 n개"와 할 일을 보여 주고, `ALERT_UNREACHABLE`이면 배정 조회의 `isAlertReachable`로 사람을 찾습니다. 이때의 `meta.summary`는 화면이 쓰지 않습니다(홈 숫자는 기본 호출의 운영 중 대상자로만 셈).
- `badges`: `INCIDENT_ACTIVE`, `INCIDENT_UNOBSERVED`(상태를 볼 수 없음), `RECOVERY_PENDING`(회복 확인 필요), `ESCALATED_119`, `LYING_CHECK`, `DEVICE_OFFLINE`, `TOO_DARK`, `VISIT_FLAG`, `FALSE_CALL_WARNING`(잘못된 자동 신고 2건, 관리자만). "지연"과 "미조치" 배지는 없앴습니다. `[팀장 결정 12/3]` (확인 1·5·8, 32번)

### 8-5. 홈 요약 (`GET /users/me/summary`)

```json
{ "data": { "activeIncidents": 1, "supplementRequests": 1, "pendingExtractions": 2, "pendingReports": 0, "unreadNotifications": 3, "isPushReachable": true } }
```

### 8-6. 사건 타임라인 (`GET /incidents/{incidentId}/timeline`)

```json
{
  "data": [
    { "at": "2026-12-08T14:32:41+09:00", "kind": "DETECTED", "source": "AUTO", "detail": { "deviceLabel": "거실" } },
    { "at": "2026-12-08T14:32:44+09:00", "kind": "PUSH_SENT", "source": "AUTO", "detail": { "step": 1 } },
    { "at": "2026-12-08T14:35:00+09:00", "kind": "NOTE", "source": "INPUT", "detail": { "text": "전화, 미수신" } }
  ]
}
```

- `kind`: `DETECTED`, `LATE_RECORD`(늦게 온 기록), `PUSH_SENT`, `PUSH_DELIVERED`, `PUSH_READ`, `PUSH_FAILED`, `STEP_CHANGED`, `RECHECK`, `UNOBSERVED`, `CALL_HOLD`, `RECOVERED`, `RESUMED`(복구 뒤 이어 감), `HELP_REQUESTED`, `SELF_CHECK`, `ESCALATED_119`, `CALL_ACCEPTED`, `CALL_FAILED`, `ACTION`, `CONTACT_VIEW_EXTENDED`, `DISPATCH_CHECK`, `CLOSE_CHECK`, `OUTCOME`, `NOTE`, `CLOSED`. `REALERT`와 `DELAYED`는 없앴습니다. `[팀장 결정 12/3]`
- 보호자에게는 이 API를 주지 않습니다.

### 8-7. 모의 119 (Discord 119 신고 채널)

모의 119 신고는 Discord 웹훅으로 119 신고 채널에 텍스트 메시지를 보내는 것입니다. 별도 서비스(`mock-119`)와 그 API(접수, 접수 목록, 회복 알림)는 두지 않습니다. `[팀장 결정 12/3]` (SQS 검토 10번, 인프라 확인)

| 보내는 때 | 호출 | 메시지 내용 |
|---|---|---|
| 접수 | `POST {웹훅 주소}?wait=true` | 모의 119 신고, 사건 번호, 접수 사유, 감지 시각, 재전송 횟수, `AD-061` 링크 |
| 정상 회복 | 같음 | 정상 회복, 사건 번호, 회복 판정 시각, `AD-061` 링크 (F-ESC-07 6번) |

- 응답: `2xx`는 성공이고, 응답의 메시지 ID를 `emergency_calls.accept_no`에 저장합니다. `429`는 긴급 큐 가시성(30초) 안이면 `retry_after`만큼 쉬고 넘으면 실패로 처리하며(부록 B 94번), `5xx`와 타임아웃은 2초·5초 간격으로 3번까지 보냅니다. `401`, `403`, `404`는 바로 접수 실패입니다(F-ESC-07 4번).
- 이름, 주소, 나이·성별, 전화번호는 메시지에 넣지 않습니다. 신고 내용은 `emergency_calls.payload_enc`에만 둡니다. 암호화가 실패한 접수는 `payload_enc`가 비고 사유가 `payload_missing_reason`에 남습니다(F-ESC-07 2번). (보안 확인 전)
- 관리자 모의 낙상(F-ADM-05)으로 만든 사건이면 접수·정상 회복 메시지의 첫머리에 `[모의 낙상]`을 붙입니다. 실제 감지에서 온 신고와 채널에서 바로 구분하기 위해서입니다. 메시지의 다른 항목은 같습니다. v0.19 `[제안]` (부록 B 296번)
- 웹훅 주소는 비밀값으로 주입하고 저장소와 로그에 넣지 않습니다. 운영 알림(F-NTF-05)과 다른 웹훅을 씁니다. (주소 관리 방법은 보안 확인 전)
- 보낸 기록은 우리 DB의 `emergency_calls`에 남고, 관리자 화면(`AD-061`)은 이 기록을 보여 줍니다.
- 접수 응답(접수 번호)을 받은 뒤에만 "119 신고됨"으로 표시합니다. 응답이 없으면 접수만 다시 시도하고 담당자·보호자에게 "119 신고가 접수되지 않았습니다. 직접 119에 전화해 주세요"를 보냅니다(F-ESC-07). `[팀장 결정 12/3]` (33번)
- DB를 확인할 수 없을 때는 119를 보내지 않습니다. 이전의 "사건 ID와 상황 문구만 보냄"은 없앴습니다(F-ESC-04). `[팀장 결정 12/3]` (21번)

### 8-8. 보고서 챗봇 (v0.13)

LLM 출력 (서버가 검사하기 전):

```json
{
  "sentences": [ { "text": "…", "chunkIds": ["c-12…"] } ]
}
```

`POST /chat/questions` 응답의 `data`:

```json
{
  "answerType": "ANSWERED",
  "sentences": [ { "text": "…", "sourceNos": [1] } ],
  "sources": [ { "no": 1, "reportId": "r-31…", "reportType": "DAILY", "reportDate": "2026-12-07", "section": 4, "sectionName": "안부확인 기록" } ],
  "statisticsLink": false
}
```

- `chunkIds`가 비었거나 검색되지 않은 조각을 가리키는 문장, 숫자가 출처 조각에 그대로 없는 문장은 서버가 지웁니다(F-CHAT-03 5번). 형식이 맞지 않으면 한 번 더 요청합니다.
- `answerType`은 `ChatAnswerType`입니다. `AGGREGATE_REDIRECT`이면 `sentences`는 고정 안내 한 줄이고, `statisticsLink`는 사회복지사이고 `SW-040`이 있을 때만 `true`입니다. `SW-040`이 있는지는 `packages/shared`의 기능 표시 `isStatisticsScreenEnabled`(기본 `false`, `SW-040`을 만들 때 `true`로 바꿈)로 압니다(v0.14 `[제안]`, 부록 B 147번). `LLM_UNAVAILABLE`이면 `sentences`는 고정 안내 한 줄이고 `sources`만 채웁니다.
- 응답 문장의 이름은 사용자가 볼 수 있는 사람만 실명으로 바꾸고, 나머지 가명은 "다른 분"으로 바꿉니다.
