import type {
  ReapplicationRequest,
  SignupResponse,
  StaffSignupRequest,
  UserApprovalRequest,
  UserApprovalResponse,
} from "@ai-care/contracts";
import { appErrorOf, createAuditLog, hashPassword, notFound, validationFailed, type FieldCipher, type Logger } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import { requestGeneralNotification, type Outbox } from "@ai-care/shared/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as repo from "./signup.repository.js";

// 담당자 가입 신청과 승인·반려·재신청 (명세 02 F-AUTH-01·02, 이슈 #86).
//
// - 가입(`POST /users`): 계정은 `PENDING`이고 신청 역할은 신청 값일 뿐입니다. 비밀번호는 argon2id 해시(`hashPassword`), 전화번호는 `_enc` 암호화입니다.
//   `ADMIN` 역할은 contracts 스키마(`SignupRequest`)가 400으로 막고, 보호자는 초대 코드가 있어야 하는 다른 길(`guardians/guardian-signup.service.ts`)로 갑니다. 가입 요청으로 역할을 올리는 길은 없습니다.
// - 승인·반려(`POST /users/{userId}/approval`, 관리자): 한 트랜잭션에서 행 잠금 → 상태 확인 → 조건부 업데이트(`PENDING`에서만)
//   → 감사 로그(`ACCOUNT_APPROVED`·`ACCOUNT_REJECTED`) → (승인이면) 일반 알림 `ACCOUNT_APPROVED`(#85 `requestGeneralNotification`)를 합니다.
//   알림 함수는 푸시 토큰이 있을 때만 아웃박스 `PUSH_SEND`를 만들고, 없으면 `notifications` 행만 만듭니다(G-50). 하나라도 실패하면 모두 되돌아갑니다.
// - 재신청(`POST /users/me/reapplication`): `REJECTED`에서만 `PENDING`으로 돌아갑니다.
// 로그·감사 로그 `detail`에는 이름·전화번호·로그인 ID·반려 사유 원문을 넣지 않습니다.

export interface SignupDeps {
  db: NodePgDatabase<typeof schema>;
  /** `_enc` 컬럼 암호화(전화번호) */
  cipher: FieldCipher;
  /** 승인 알림의 `PUSH_SEND`를 승인과 같은 트랜잭션에 넣고 커밋 뒤 발행합니다. */
  outbox: Outbox;
  logger: Logger;
}

export interface SignupActor {
  userId: string;
}

export function createSignupService(deps: SignupDeps) {
  const { db, cipher, outbox, logger } = deps;

  async function assertAgency(agencyId: string): Promise<void> {
    if (!(await repo.agencyExists(db, agencyId))) {
      throw validationFailed([{ field: "agencyId", reason: "not_found" }]);
    }
  }

  return {
    /**
     * `POST /users` 담당자 가입 신청. 201 `{ id, status: "PENDING" }`.
     * - 400 `VALIDATION_FAILED`: 없는 기관(`agencyId`/`not_found`). 형식 오류는 라우트의 스키마가 먼저 거릅니다.
     * - 409 `USER_LOGIN_ID_TAKEN`: 이미 있는 로그인 ID(삭제된 계정 포함. 로그인 ID는 다시 쓰지 않음).
     */
    async signup(body: StaffSignupRequest, traceId: string): Promise<SignupResponse> {
      await assertAgency(body.agencyId);
      const [passwordHash, phoneEnc] = await Promise.all([hashPassword(body.password), cipher.encrypt("phone", body.phone)]);
      try {
        const { id } = await repo.insertApplication(db, {
          loginId: body.loginId,
          passwordHash,
          name: body.name,
          phoneEnc,
          role: body.role,
          agencyId: body.agencyId,
          termsVersion: body.termsVersion,
        });
        logger.info("가입 신청을 받음", { traceId, userId: id });
        return { id, status: "PENDING" };
      } catch (error) {
        if (repo.isLoginIdTaken(error)) {
          throw appErrorOf("USER_LOGIN_ID_TAKEN");
        }
        throw error;
      }
    },

    /**
     * `POST /users/{userId}/approval` (관리자. 역할 검사는 라우트가 함).
     * - 404 `RESOURCE_NOT_FOUND`: 없거나 삭제된 계정.
     * - 403 `AUTH_ROLE_FORBIDDEN`: 소속 기관이 있는 관리자가 다른 기관의 신청을 처리하려 함(`GET /users`와 같은 범위).
     * - 409 `USER_STATUS_CONFLICT`(`details.status`): `PENDING`이 아님(이미 승인·반려됨, 정지됨).
     */
    async decide(actor: SignupActor, userId: string, body: UserApprovalRequest, traceId: string): Promise<UserApprovalResponse> {
      return outbox.transaction(async (ctx) => {
        const { tx } = ctx;
        const applicant = await repo.lockApplicant(tx, userId);
        if (!applicant) {
          throw notFound();
        }
        const adminAgencyId = await repo.findAdminAgencyId(tx, actor.userId);
        if (adminAgencyId !== null && applicant.agencyId !== adminAgencyId) {
          throw appErrorOf("AUTH_ROLE_FORBIDDEN");
        }
        if (applicant.status !== "PENDING") {
          throw appErrorOf("USER_STATUS_CONFLICT", { status: applicant.status });
        }
        const audit = createAuditLog({ store: createAuditStore(tx) });

        if (body.decision === "APPROVE") {
          const approved = await repo.approveApplicant(tx, { userId, role: body.role, adminUserId: actor.userId });
          if (!approved) {
            // 행을 잠근 뒤라 보통 일어나지 않습니다. 일어나면 감사 로그·알림 없이 409로 끝냅니다.
            throw appErrorOf("USER_STATUS_CONFLICT", { status: applicant.status });
          }
          await audit.record({
            action: "ACCOUNT_APPROVED",
            actor: { type: "USER", id: actor.userId },
            targetId: userId,
            result: "SUCCESS",
            detail: { appliedRole: applicant.role, approvedRole: approved.role },
            traceId,
          });
          await requestGeneralNotification(ctx, { userId, type: "ACCOUNT_APPROVED", reference: null, traceId });
          return { id: userId, status: "ACTIVE", role: approved.role, approvedAt: approved.approvedAt.toISOString(), rejectedReason: null };
        }

        const rejected = await repo.rejectApplicant(tx, { userId, reason: body.reason });
        if (!rejected) {
          throw appErrorOf("USER_STATUS_CONFLICT", { status: applicant.status });
        }
        await audit.record({
          action: "ACCOUNT_REJECTED",
          actor: { type: "USER", id: actor.userId },
          targetId: userId,
          result: "SUCCESS",
          // 사유 원문은 개인정보가 섞일 수 있어 넣지 않습니다(사유는 `users.rejected_reason`에 있음).
          detail: { appliedRole: applicant.role },
          traceId,
        });
        return { id: userId, status: "REJECTED", role: rejected.role, approvedAt: null, rejectedReason: body.reason };
      });
    },

    /**
     * `POST /users/me/reapplication` (로그인한 본인. 승인 대기·반려 계정도 부를 수 있는 경로). 200 `{ id, status: "PENDING" }`.
     * - 409 `USER_STATUS_CONFLICT`(`details.status`): `REJECTED`가 아님(승인 대기 중, 이미 승인됨).
     * - 400 `VALIDATION_FAILED`: 없는 기관.
     */
    async reapply(actor: SignupActor, body: ReapplicationRequest, traceId: string): Promise<SignupResponse> {
      const status = await repo.findStatus(db, actor.userId);
      if (status !== "REJECTED") {
        throw appErrorOf("USER_STATUS_CONFLICT", { status });
      }
      await assertAgency(body.agencyId);
      const phoneEnc = await cipher.encrypt("phone", body.phone);
      const updated = await repo.reapply(db, actor.userId, {
        name: body.name,
        phoneEnc,
        role: body.role,
        agencyId: body.agencyId,
        termsVersion: body.termsVersion,
      });
      if (!updated) {
        // 확인과 갱신 사이에 상태가 바뀜(동시에 두 번 누름 등).
        throw appErrorOf("USER_STATUS_CONFLICT", { status: await repo.findStatus(db, actor.userId) });
      }
      logger.info("가입을 다시 신청함", { traceId, userId: actor.userId });
      return { id: actor.userId, status: "PENDING" };
    },
  };
}
