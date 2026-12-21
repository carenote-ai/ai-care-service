import { DailyReportContent, IncidentReportContent, VISIT_LOG_SCHEMA_VERSION } from "@ai-care/contracts";
import { formatDisplayNo } from "@ai-care/shared/incident";
import { buildIncidentReportContent, GUARDIAN_FALLBACK_TEXT } from "@ai-care/shared/reports";
import { verifyPassword, hashPassword, type FieldCipher, type Logger } from "@ai-care/shared";
import { schema as t } from "@ai-care/shared/db";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { revokeUserRefreshTokens } from "../auth/refresh-tokens.js";
import { SEED_DEVICE_TOKEN_IDS, SEED_IDS, SEED_LOGIN_IDS, SEED_RECIPIENT_CODE, SEED_RECIPIENT_PHONE_TOKEN_IDS } from "./ids.js";

// 테스트 계정과 시드 데이터 (명세 02 F-AUTH-08, 이슈 #89).
// 계정 4개(관리자, 1차·2차 담당자, 보호자), 기관 1곳, 가상 대상자 1명과 기기 3대(카메라 2대와 시뮬레이터 1대), 1·2차 배정과 보호자 연결,
// 안부확인 기록·이미 끝난 사건·보고서 예시를 넣습니다. 로그인 없는 돌봄 대상자는 `users`에 두지 않습니다(7장 4-1).
//
// - 두 번 실행해도 중복되지 않습니다: 모든 행의 ID가 고정이고 `ON CONFLICT DO NOTHING`으로 넣습니다.
//   이미 있는 행은 고치지 않습니다. 사건·보고서는 지울 수 없는 표라서 지우고 다시 넣는 방식을 쓰지 않습니다.
//   예외는 계정 비밀번호입니다: 환경변수 값이 저장된 해시와 다르면 새 값으로 바꾸고 잠금·갱신 토큰을 풀어 줍니다
//   (비밀번호를 잊었을 때 시드로 다시 넣는 길, F-AUTH-09).
// - 비밀번호·이메일은 저장소에 없고 환경변수로만 받습니다. 값은 로그와 출력에 쓰지 않습니다.
// - 모든 이름·번호·주소는 가상입니다(S5). 진행 중 사건은 넣지 않습니다(시연 때 시뮬레이터가 만듭니다).

export interface SeedAccounts {
  adminEmail: string;
  adminPassword: string;
  careWorkerPassword: string;
  socialWorkerPassword: string;
  guardianPassword: string;
}

export interface SeedDeps {
  db: NodePgDatabase<typeof t>;
  /** `_enc` 컬럼을 암호화합니다. 로컬은 `createFieldCipher({ kind: "local", service: "api", … })`. */
  cipher: FieldCipher;
  logger: Logger;
}

export interface SeedResult {
  /** 이번에 새로 넣은 행 수(표 이름별). 이미 있던 행은 세지 않습니다. */
  inserted: Record<string, number>;
  /** 이미 있던 계정의 비밀번호를 환경변수 값으로 바꾼 로그인 ID */
  passwordReset: string[];
  /**
   * 넣지 않고 건너뛴 예시 묶음. `incidents`는 지난 사건 예시의 표시 번호를 다른 사건이 이미 쓰고 있어
   * 사건·조치·감지 카메라·사건 보고서 예시를 넣지 않았다는 뜻입니다(운영 DB에서 시연 시드를 돌릴 때).
   */
  skipped: string[];
}

const KST = "+09:00";
const at = (local: string) => new Date(`${local}${KST}`);
const TERMS_VERSION = "v1";

type NewUser = typeof t.users.$inferInsert;

export async function runSeed(deps: SeedDeps, accounts: SeedAccounts): Promise<SeedResult> {
  const { db, cipher, logger } = deps;
  const inserted: Record<string, number> = {
    agencies: 0,
    users: 0,
    recipients: 0,
    recipient_assignments: 0,
    guardians: 0,
    devices: 0,
    recipient_devices: 0,
    visit_logs: 0,
    incidents: 0,
    incident_actions: 0,
    incident_devices: 0,
    reports: 0,
  };
  const passwordReset: string[] = [];
  const skipped: string[] = [];
  const count = (table: string, rows: readonly unknown[]) => {
    inserted[table] = (inserted[table] ?? 0) + rows.length;
  };

  const phoneOf = (n: number) => cipher.encrypt("phone", `010-0000-${String(n).padStart(4, "0")}`);
  const emailEnc = await cipher.encrypt("email", accounts.adminEmail);
  const hashes = {
    admin: await hashPassword(accounts.adminPassword),
    careWorker: await hashPassword(accounts.careWorkerPassword),
    socialWorker: await hashPassword(accounts.socialWorkerPassword),
    guardian: await hashPassword(accounts.guardianPassword),
  };

  await db.transaction(async (tx) => {
    // ── 기관 1곳 (F-RCP-01: P0 단계에서는 시드로 기관 1곳) ───────────────
    const agency = await tx
      .insert(t.agencies)
      .values({ id: SEED_IDS.agency, sido: "서울특별시", sigungu: "○○구", name: "시범 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .onConflictDoNothing()
      .returning({ id: t.agencies.id });
    count("agencies", agency);

    // ── 계정. 이미 같은 로그인 ID가 있으면 그 계정의 ID를 이어서 씁니다 ───
    const upsertUser = async (
      key: keyof typeof SEED_LOGIN_IDS,
      password: string,
      hash: string,
      values: Omit<NewUser, "id" | "loginId" | "passwordHash" | "termsVersion" | "termsAgreedAt">,
    ): Promise<string> => {
      const loginId = SEED_LOGIN_IDS[key];
      const id = SEED_IDS.users[key];
      const created = await tx
        .insert(t.users)
        .values({ id, loginId, passwordHash: hash, termsVersion: TERMS_VERSION, termsAgreedAt: at("2026-11-24T09:00:00"), ...values })
        .onConflictDoNothing()
        .returning({ id: t.users.id });
      if (created.length > 0) {
        count("users", created);
        return id;
      }
      const [existing] = await tx.select({ id: t.users.id, passwordHash: t.users.passwordHash }).from(t.users).where(eq(t.users.loginId, loginId));
      if (!existing) {
        throw new Error(`계정을 넣지 못했습니다: ${loginId} (ID가 이미 다른 계정에 쓰이고 있습니다)`);
      }
      if (!(await verifyPassword(password, existing.passwordHash))) {
        await tx
          .update(t.users)
          .set({ passwordHash: hash, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null })
          .where(eq(t.users.id, existing.id));
        await revokeUserRefreshTokens(tx, existing.id);
        passwordReset.push(loginId);
      }
      return existing.id;
    };

    const adminId = await upsertUser("admin", accounts.adminPassword, hashes.admin, {
      name: "가상관리자",
      phoneEnc: await phoneOf(5),
      role: "ADMIN",
      status: "ACTIVE",
      agencyId: null,
      emailEnc,
    });
    const approval = { approvedBy: adminId, approvedAt: at("2026-11-24T09:30:00") };
    const careWorkerId = await upsertUser("careWorker", accounts.careWorkerPassword, hashes.careWorker, {
      name: "가상지원사A",
      phoneEnc: await phoneOf(1),
      role: "CARE_WORKER",
      status: "ACTIVE",
      agencyId: SEED_IDS.agency,
      ...approval,
    });
    const socialWorkerId = await upsertUser("socialWorker", accounts.socialWorkerPassword, hashes.socialWorker, {
      name: "가상복지사A",
      phoneEnc: await phoneOf(3),
      role: "SOCIAL_WORKER",
      status: "ACTIVE",
      agencyId: SEED_IDS.agency,
      ...approval,
    });
    const guardianUserId = await upsertUser("guardian", accounts.guardianPassword, hashes.guardian, {
      name: "가상보호자A",
      phoneEnc: await phoneOf(4),
      role: "GUARDIAN",
      status: "ACTIVE",
      agencyId: null,
    });

    // ── 가상 대상자 1명 ──────────────────────────────────────────────────
    const recipient = await tx
      .insert(t.recipients)
      .values({
        id: SEED_IDS.recipient,
        recipientCode: SEED_RECIPIENT_CODE,
        name: "가상대상자01",
        birthDate: "1944-01-01",
        gender: "F",
        addressRegion: "○○시 ○○동",
        addressDetailEnc: await cipher.encrypt("address", "○○아파트 ○○동 ○○호 (가상 주소)"),
        phoneEnc: await phoneOf(10),
        agencyId: SEED_IDS.agency,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-11-24",
        emergencyContactsEnc: await cipher.encrypt(
          "contact",
          JSON.stringify([{ name: "가상보호자A", relationship: "자녀", phone: "010-0000-0004" }]),
        ),
        livingNotes: "가상 생활환경 메모",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        collectionConsentedAt: at("2026-11-24T10:00:00"),
        healthConsentedAt: at("2026-11-24T10:00:00"),
        liveVideoConsentedAt: at("2026-11-24T10:00:00"),
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .onConflictDoNothing()
      .returning({ id: t.recipients.id });
    count("recipients", recipient);

    // ── 1·2차 배정과 보호자 연결 ─────────────────────────────────────────
    const assignments = await tx
      .insert(t.recipientAssignments)
      .values([
        { id: SEED_IDS.assignments.first, recipientId: SEED_IDS.recipient, userId: careWorkerId, alertPriority: 1 },
        { id: SEED_IDS.assignments.second, recipientId: SEED_IDS.recipient, userId: socialWorkerId, alertPriority: 2 },
      ])
      .onConflictDoNothing()
      .returning({ id: t.recipientAssignments.id });
    count("recipient_assignments", assignments);

    const guardianLink = await tx
      .insert(t.guardians)
      .values({ id: SEED_IDS.guardianLink, recipientId: SEED_IDS.recipient, userId: guardianUserId, relationship: "자녀", linkedAt: at("2026-11-24T10:30:00") })
      .onConflictDoNothing()
      .returning({ id: t.guardians.id });
    count("guardians", guardianLink);

    // ── 등록된 기기 3대. 토큰은 저장하지 않고 `token_id`만 둡니다(ids.ts) ─
    const devices = await tx
      .insert(t.devices)
      .values([
        {
          id: SEED_IDS.devices.bedroom,
          recipientId: SEED_IDS.recipient,
          location: "BEDROOM",
          label: "안방",
          status: "ACTIVE",
          tokenId: SEED_DEVICE_TOKEN_IDS.bedroom,
          floorLineY: "0.8",
          appVersion: "0.1.0",
        },
        {
          id: SEED_IDS.devices.livingRoom,
          recipientId: SEED_IDS.recipient,
          location: "LIVING_ROOM",
          label: "거실",
          status: "ACTIVE",
          tokenId: SEED_DEVICE_TOKEN_IDS.livingRoom,
          floorLineY: "0.8",
          appVersion: "0.1.0",
        },
        {
          // 감지 앱 대신 이벤트 시뮬레이터(`tools/device-simulator`, #92)가 쓰는 기기. 서버는 이 기기의 이벤트로 만든 사건에 테스트 표시를 붙입니다.
          // 관리자 모의 낙상(F-ADM-05, #415)이 고를 수 있는 기기이기도 합니다(`is_simulator`). 이미 시드가 들어간 DB는 마이그레이션 `202612092330_mock_fall`이 켭니다.
          id: SEED_IDS.devices.simulator,
          recipientId: SEED_IDS.recipient,
          location: "OTHER",
          label: "시뮬레이터",
          status: "ACTIVE",
          tokenId: SEED_DEVICE_TOKEN_IDS.simulator,
          floorLineY: "0.8",
          appVersion: "0.1.0",
          isDemoModeAllowed: true,
          isSimulator: true,
        },
      ])
      .onConflictDoNothing()
      .returning({ id: t.devices.id });
    count("devices", devices);

    // ── 시뮬레이터 전용 대상자 폰 1대(#170). 도움 요청은 기기 이벤트가 아니라 대상자 폰 토큰으로 `POST /help-requests`를 부릅니다. 토큰은 저장하지 않고 `token_id`만 둡니다 ─
    const recipientPhones = await tx
      .insert(t.recipientDevices)
      .values({ id: SEED_IDS.recipientPhones.simulator, recipientId: SEED_IDS.recipient, tokenId: SEED_RECIPIENT_PHONE_TOKEN_IDS.simulator, appVersion: "0.1.0" })
      .onConflictDoNothing()
      .returning({ id: t.recipientDevices.id });
    count("recipient_devices", recipientPhones);

    // ── 안부확인 기록. 값은 `eval/expected`의 N01(방문)·N02(전화)를 따릅니다 ─
    // N02는 eval에서 다른 가상 대상자(TEST-S02)의 기록이라 이 대상자로 옮기고, 같은 날 중복으로 보이지 않게 날짜만 하루 뒤로 잡았습니다.
    const visitLogs = await tx
      .insert(t.visitLogs)
      .values([
        {
          id: SEED_IDS.visitLogs.visit,
          recipientId: SEED_IDS.recipient,
          careWorkerId,
          schemaVersion: VISIT_LOG_SCHEMA_VERSION,
          status: "CONFIRMED",
          source: "FORM",
          visitDate: "2026-12-01",
          startTime: "10:05",
          endTime: "10:40",
          serviceType: "VISIT",
          health: "GOOD",
          mealStatus: "CONFIRMED",
          mealCount: 2,
          medication: "TAKEN",
          emotion: "STABLE",
          specialNote: "NONE",
          memo: "아침과 점심을 드셨고 약도 드신 것을 약통으로 확인함. 경로당에 다녀오실 예정이라고 하심.",
          temperatureC: 36.4,
          systolicBp: 124,
          diastolicBp: 78,
          fallRiskEnv: "OK",
          fireHeating: "OK",
          cameraStatus: "OK",
          confirmedAt: at("2026-12-01T10:45:00"),
        },
        {
          id: SEED_IDS.visitLogs.phone,
          recipientId: SEED_IDS.recipient,
          careWorkerId,
          schemaVersion: VISIT_LOG_SCHEMA_VERSION,
          status: "CONFIRMED",
          source: "FORM",
          visitDate: "2026-12-02",
          startTime: "14:10",
          endTime: "14:18",
          serviceType: "PHONE",
          health: "GOOD",
          mealStatus: "CONFIRMED",
          mealCount: 1,
          medication: "TAKEN",
          emotion: "STABLE",
          specialNote: "NONE",
          memo: "점심을 드셨다고 하심. 오후에는 댁에서 쉬겠다고 하심.",
          callResult: "ANSWERED",
          voiceAbnormality: "NONE",
          confirmedAt: at("2026-12-02T14:20:00"),
        },
      ])
      .onConflictDoNothing()
      .returning({ id: t.visitLogs.id });
    count("visit_logs", visitLogs);

    // ── 이미 끝난 사건 둘(진행 중 사건은 넣지 않습니다) ───────────────────
    // 07장 5의 제약을 지킵니다: 체인이 진행 중인 사건(`NOTIFYING_*`)이 아니므로 대상자별 유일 제약에 걸리지 않고,
    // 끝난 사건이라 `timer_phase`·`timer_due_at`은 비웁니다. 표시 번호는 `{종류}-{한국 날짜}-{순번}`입니다.
    // 운영 DB(시연 시드, `src/db/seed-demo.ts`)에서는 같은 날짜의 실제 사건이 이미 이 표시 번호를 쓰고 있을 수 있습니다.
    // 그때 사건을 넣으면 유일 제약 때문에 조용히 건너뛰고, 그 사건을 가리키는 조치·카메라가 외래 키에 걸려 시드 전체가 실패합니다.
    // 그래서 표시 번호를 다른 사건이 쓰고 있으면 지난 사건 예시 묶음(사건·조치·감지 카메라·사건 보고서)만 건너뜁니다.
    const sampleIncidentIds = [SEED_IDS.incidents.resolved, SEED_IDS.incidents.dismissed];
    const sampleDisplayNos = [formatDisplayNo("FALL", "20261203", 1), formatDisplayNo("FALL", "20261205", 1)];
    const takenDisplayNos = await tx
      .select({ id: t.incidents.id })
      .from(t.incidents)
      .where(and(inArray(t.incidents.displayNo, sampleDisplayNos), notInArray(t.incidents.id, sampleIncidentIds)))
      .limit(1);
    const withIncidentSamples = takenDisplayNos.length === 0;
    if (!withIncidentSamples) skipped.push("incidents");

    if (withIncidentSamples) {
      const incidents = await tx
        .insert(t.incidents)
        .values([
          {
            id: SEED_IDS.incidents.resolved,
            displayNo: formatDisplayNo("FALL", "20261203", 1),
            recipientId: SEED_IDS.recipient,
            type: "FALL",
            status: "RESOLVED",
            escalationMode: "CHAIN",
            isTest: true,
            traceId: "5eed0000000000000000000000000001",
            sourceDeviceId: SEED_IDS.devices.bedroom,
            sourceEventId: "71000000-0000-4000-8000-000000000001",
            detectedAt: at("2026-12-03T14:20:00"),
            confirmedAt: at("2026-12-03T14:20:05"),
            score: 82,
            verification: "OK",
            currentStep: 1,
            stepEnteredAt: at("2026-12-03T14:20:06"),
            step1NotifiedAt: at("2026-12-03T14:20:08"),
            receivedAt: at("2026-12-03T14:20:06"),
            closedAt: at("2026-12-03T14:48:00"),
            closedBy: careWorkerId,
            closeMethod: "VISIT",
            outcome: "REAL_FALL",
            outcomeBy: careWorkerId,
            outcomeAt: at("2026-12-03T14:50:00"),
          },
          {
            id: SEED_IDS.incidents.dismissed,
            displayNo: formatDisplayNo("FALL", "20261205", 1),
            recipientId: SEED_IDS.recipient,
            type: "FALL",
            status: "DISMISSED",
            escalationMode: "CHAIN",
            isTest: true,
            traceId: "5eed0000000000000000000000000002",
            sourceDeviceId: SEED_IDS.devices.livingRoom,
            sourceEventId: "71000000-0000-4000-8000-000000000002",
            detectedAt: at("2026-12-05T09:10:00"),
            confirmedAt: at("2026-12-05T09:10:05"),
            score: 61,
            verification: "OK",
            currentStep: 1,
            stepEnteredAt: at("2026-12-05T09:10:06"),
            step1NotifiedAt: at("2026-12-05T09:10:08"),
            receivedAt: at("2026-12-05T09:10:06"),
            closedAt: at("2026-12-05T09:13:00"),
            closedBy: careWorkerId,
            closeMethod: "SCREEN_ONLY",
            outcome: "FALSE_ALARM",
            falseAlarmReason: "PICK_UP",
            outcomeBy: careWorkerId,
            outcomeAt: at("2026-12-05T09:13:00"),
          },
        ])
        .onConflictDoNothing()
        .returning({ id: t.incidents.id });
      count("incidents", incidents);

      const actions = await tx
        .insert(t.incidentActions)
        .values([
          {
            incidentId: SEED_IDS.incidents.resolved,
            userId: careWorkerId,
            actionType: "ON_SITE",
            closeMethod: "VISIT",
            memo: "가상 시드 데이터: 현장 방문 확인",
            clientRequestId: "seed-action-resolved",
            actedAt: at("2026-12-03T14:48:00"),
          },
          {
            incidentId: SEED_IDS.incidents.dismissed,
            userId: careWorkerId,
            actionType: "FALSE_ALARM",
            closeMethod: "SCREEN_ONLY",
            memo: "가상 시드 데이터: 물건을 줍는 동작",
            clientRequestId: "seed-action-dismissed",
            actedAt: at("2026-12-05T09:13:00"),
          },
        ])
        .onConflictDoNothing()
        .returning({ id: t.incidentActions.id });
      count("incident_actions", actions);

      // 지난 사건이 어느 카메라에서 감지됐는지(사건 목록·기록의 카메라 이름). 사건을 만든 이벤트(`source_event_id`)와 같은 이벤트·시각입니다.
      // 이 표에는 유일 제약이 없어 고정 ID가 있는 행을 건너뛰는 것으로 중복을 막습니다. 이미 있는 행은 고치지 않습니다.
      const incidentCameras = await tx
        .insert(t.incidentDevices)
        .values([
          {
            id: SEED_IDS.incidentDevices.resolved,
            incidentId: SEED_IDS.incidents.resolved,
            deviceId: SEED_IDS.devices.bedroom,
            eventId: "71000000-0000-4000-8000-000000000001",
            eventType: "FALL_DETECTED",
            detectedAt: at("2026-12-03T14:20:00"),
          },
          {
            id: SEED_IDS.incidentDevices.dismissed,
            incidentId: SEED_IDS.incidents.dismissed,
            deviceId: SEED_IDS.devices.livingRoom,
            eventId: "71000000-0000-4000-8000-000000000002",
            eventType: "FALL_DETECTED",
            detectedAt: at("2026-12-05T09:10:00"),
          },
        ])
        .onConflictDoNothing()
        .returning({ id: t.incidentDevices.id });
      count("incident_devices", incidentCameras);
    }

    // ── 보고서 예시. 검토자는 2차 담당자(사회복지사)이고 검토 대기 상태로 둡니다 ─
    const dailyContent = DailyReportContent.parse({
      header: {
        who: "가상대상자01 (담당 가상지원사A · 가상복지사A)",
        when: "2026-12-01",
        where: ["안방", "거실"],
        what: "일일 케어 리포트(시드 예시)",
        how: "카메라 감지와 방문 안부확인 1회",
        why: "일상 안전 확인",
      },
      summaryLine: { text: "건강 양호, 식사 2끼와 복약을 확인했습니다.", source: "AI" },
      overallStatus: { activity: "NORMAL", health: "GOOD", meal: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "STABLE" },
      activity: {
        postureMinutes: { standing: 180, sitting: 360, lying: 480, absent: 420 },
        byCamera: [
          { deviceId: SEED_IDS.devices.bedroom, label: "안방", activeMinutes: 300, uptimePct: 98, detectableMinutes: 1411 },
          { deviceId: SEED_IDS.devices.livingRoom, label: "거실", activeMinutes: 240, uptimePct: 97, detectableMinutes: 1397 },
        ],
        hourly: [
          { hour: 9, activityIndex: 3 },
          { hour: 10, activityIndex: 5 },
        ],
        baseline: null,
      },
      visitLogs: [
        {
          visitLogId: SEED_IDS.visitLogs.visit,
          serviceName: "안전지원-안부확인-방문 안부확인",
          startTime: "10:05",
          endTime: "10:40",
          durationMin: 35,
          workSummary: { text: "방문해 식사와 복약을 확인했습니다.", source: "AI" },
        },
      ],
      anomalies: [],
      incidents: [],
      recommendations: [{ text: "현재 생활 패턴을 유지하도록 안부 확인을 이어 갑니다.", basis: [SEED_IDS.visitLogs.visit] }],
      guardian: { summaryLine: "건강하게 지내셨습니다.", recommendations: [] },
    });
    // 사건 보고서 예시는 워커가 만드는 것과 같은 함수(`buildIncidentReportContent`)로 만들어 검토 화면에 영문 코드가 보이지 않게 합니다(#1034).
    // 값은 위에서 넣은 사건 `FALL-20261203-0001`(안방 카메라, 방문으로 끝남)과 같고, 시드 사건에는 특징값이 없어 감지 기준(`fall`)은 주지 않습니다.
    const incidentContent = IncidentReportContent.parse(
      buildIncidentReportContent(
        {
          agency: { sido: "서울특별시", sigungu: "○○구", name: "시범 기관" },
          recipient: {
            name: "가상대상자01",
            birthDate: "1944-01-01",
            gender: "F",
            addressRegion: "○○시 ○○동",
            benefitType: "BASIC",
            serviceStartDate: "2026-11-24",
            careGroup: "INTENSIVE",
            isSpecializedSupport: false,
            livingNotes: "가상 생활환경 메모",
          },
          incident: {
            type: "FALL",
            status: "RESOLVED",
            isTest: true,
            outcome: "REAL_FALL",
            falseAlarmReason: null,
            closeMethod: "VISIT",
            closedAt: at("2026-12-03T14:48:00"),
            closerName: "가상지원사A",
            recheckResult: null,
            detectedAt: at("2026-12-03T14:20:00"),
            score: 82,
            features: null,
            verification: "OK",
            isEscalated: false,
          },
          timeline: [
            { at: at("2026-12-03T14:20:00").toISOString(), kind: "DETECTED", source: "AUTO", detail: { type: "FALL", deviceLabel: "안방" } },
            { at: at("2026-12-03T14:48:00").toISOString(), kind: "ACTION", source: "AUTO", detail: { actionType: "ON_SITE", closeMethod: "VISIT" } },
            { at: at("2026-12-03T14:48:00").toISOString(), kind: "CLOSED", source: "AUTO", detail: { status: "RESOLVED", closeMethod: "VISIT" } },
            { at: at("2026-12-03T14:50:00").toISOString(), kind: "OUTCOME", source: "AUTO", detail: { outcome: "REAL_FALL" } },
          ],
          actions: [{ actedAt: at("2026-12-03T14:48:00"), actionType: "ON_SITE", closeMethod: "VISIT", memo: "가상 시드 데이터: 현장 방문 확인" }],
          emergencyTrigger: null,
          devices: [{ label: "안방", detectedAt: at("2026-12-03T14:20:00") }],
          fall: null,
          supplement: null,
        },
        {
          original: {
            what: "안방에서 낙상이 감지되어 1차 담당자가 현장을 확인했습니다. (시드 예시)",
            how: "1차 담당자가 방문해 상태를 확인하고 사건을 종료했습니다.",
            plan: "안부 확인을 이어 가며 같은 시간대 움직임을 살핍니다. (시드 예시)",
          },
          guardian: { summaryLine: "낙상이 있었으나 담당자가 방문해 확인했습니다.", planSummary: "" },
        },
        (text) => text,
        GUARDIAN_FALLBACK_TEXT,
      ),
    );
    const reportRows: (typeof t.reports.$inferInsert)[] = [
      {
        id: SEED_IDS.reports.daily,
        type: "DAILY",
        recipientId: SEED_IDS.recipient,
        reportDate: "2026-12-01",
        status: "PENDING_REVIEW",
        content: dailyContent,
        aiStatus: "OK",
        modelName: "seed-fixture",
        promptVersion: "seed",
        generationMs: 0,
        hasAnomaly: false,
        isTest: true,
      },
      {
        id: SEED_IDS.reports.incident,
        type: "INCIDENT",
        recipientId: SEED_IDS.recipient,
        incidentId: SEED_IDS.incidents.resolved,
        status: "PENDING_REVIEW",
        content: incidentContent,
        aiStatus: "OK",
        modelName: "seed-fixture",
        promptVersion: "seed",
        generationMs: 0,
        hasAnomaly: false,
        isTest: true,
      },
    ];
    const reports = await tx
      .insert(t.reports)
      .values(withIncidentSamples ? reportRows : reportRows.filter((row) => row.type !== "INCIDENT"))
      .onConflictDoNothing()
      .returning({ id: t.reports.id });
    count("reports", reports);
  });

  logger.info("시드를 넣었습니다", { inserted, passwordReset, skipped });
  return { inserted, passwordReset, skipped };
}
