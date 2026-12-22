import { PasswordChangeRequest, UserAbsenceRequest, UserListQuery } from "@ai-care/contracts";
import { ok, okList, type FieldCipher } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { assertWebRequest, parseCookies, REFRESH_COOKIE } from "../auth/cookie.js";
import type { AuthDeps } from "../auth/auth.service.js";
import { createPasswordService } from "./password.service.js";
import { createAbsenceService } from "./absence.service.js";
import { getHomeSummary } from "./summary.service.js";
import { getMe, listUsers } from "./users.service.js";

// `GET /api/v1/users/me` (06장 2-1). 승인 대기·반려 계정도 부를 수 있어야 앱이 `CM-030`을 열 수 있습니다(`allowInactive`).
// `GET /api/v1/users/me/summary` (06장 8-5): 홈 화면용 건수(이슈 #289).
// `GET /api/v1/users` (관리자): 담당자 배정 화면이 후보를 고릅니다(#90).
// `GET`·`PUT`·`DELETE /api/v1/users/me/absence` (06장 2-1, F-RCP-06, #194): 생활지원사·사회복지사의 부재 기간.

/** 부재를 설정할 수 있는 역할(06장 2-1 "CW, SW"). */
const ABSENCE_ROLES = ["CARE_WORKER", "SOCIAL_WORKER"] as const;

export function userRoutes(deps: AuthDeps, cipher?: FieldCipher) {
  const guard = createAccessGuard(deps);
  const absence = createAbsenceService(deps.db);
  const password = createPasswordService(deps.db);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/users/me",
      {
        schema: { tags: ["users"], summary: "내 정보(역할, 상태, 소속 기관 이름, 알림 배정 여부, 임시 비밀번호 여부)" },
        onRequest: guard({ allowInactive: true }),
      },
      async (request, reply) => {
        const me = await getMe(deps.db, requireAuthUser(request).userId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, me);
      },
    );

    // `PATCH /users/me` 비밀번호 변경(`CM-011`, #163). 지금 비밀번호 확인, 같은 값 거부. 이 기기의 세션만 남기고 다른 기기의 갱신 토큰을 폐기합니다.
    app.patch(
      "/users/me",
      {
        schema: {
          tags: ["users"],
          summary: "내 비밀번호 변경(지금 비밀번호 확인, 지금과 같은 값은 400, 다른 기기의 갱신 토큰 폐기, 임시 비밀번호 상태 해제)",
          body: PasswordChangeRequest,
        },
        onRequest: guard(),
      },
      async (request, reply) => {
        const { currentPassword, newPassword, refreshToken } = request.body;
        let keep = refreshToken ?? null;
        if (!keep) {
          const cookieToken = parseCookies(request.headers.cookie)[REFRESH_COOKIE];
          if (cookieToken) {
            assertWebRequest(request.headers, deps.webOrigins);
            keep = cookieToken;
          }
        }
        const data = await password.change(requireAuthUser(request).userId, { currentPassword, newPassword }, keep);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, data);
      },
    );

    app.get(
      "/users/me/summary",
      {
        schema: { tags: ["users"], summary: "홈 요약 건수(진행 중 사건, 보완 요청, 추출 확인 대기, 검토 대기 보고서, 읽지 않은 알림, 푸시 수신 가능). 내게 배정된 대상자만 셈" },
        onRequest: guard(),
      },
      async (request, reply) => {
        const summary = await getHomeSummary(deps.db, requireAuthUser(request));
        reply.header("cache-control", "no-store");
        return ok(request.traceId, summary);
      },
    );

    app.get(
      "/users/me/absence",
      {
        schema: { tags: ["users"], summary: "내 부재 기간(진행 중이거나 예정인 1건, 없으면 null). 생활지원사·사회복지사" },
        onRequest: guard({ roles: [...ABSENCE_ROLES] }),
      },
      async (request, reply) => {
        const data = await absence.get(requireAuthUser(request).userId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, data);
      },
    );

    app.put(
      "/users/me/absence",
      {
        schema: { tags: ["users"], summary: "부재 기간 설정(있으면 바꿈). 끝이 시작이나 지금보다 앞서면 400", body: UserAbsenceRequest },
        onRequest: guard({ roles: [...ABSENCE_ROLES] }),
      },
      async (request, reply) => {
        const data = await absence.set(requireAuthUser(request).userId, request.body, request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, data);
      },
    );

    app.delete(
      "/users/me/absence",
      {
        schema: { tags: ["users"], summary: "부재 해제" },
        onRequest: guard({ roles: [...ABSENCE_ROLES] }),
      },
      async (request, reply) => {
        await absence.clear(requireAuthUser(request).userId, request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, null);
      },
    );

    app.get(
      "/users",
      {
        schema: { tags: ["users"], summary: "사용자 목록(관리자). 담당자 배정 화면의 후보는 status=ACTIVE", querystring: UserListQuery },
        onRequest: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const { items, nextCursor } = await listUsers(deps.db, requireAuthUser(request).userId, request.query, cipher);
        reply.header("cache-control", "no-store");
        return okList(request.traceId, items, nextCursor);
      },
    );
  };
}
