import { schema as t } from "@ai-care/shared/db";
import { SEED_IDS, SEED_LOCAL_DEMO } from "./ids.js";
import type { SeedDeps } from "./seed.js";

// 로컬 시연 전용 가상 대상자 02~06과 시뮬레이터 기기 (#469).
// 관리자 모의 낙상(F-ADM-05)은 대상자에게 끝나지 않은 사건이 있으면 409이므로, 연달아 누르려면 대상자가 여럿 필요합니다.
// 로컬 진입점(`src/db/seed.ts`)만 부릅니다. 운영 시연 시드(`demo.ts`)도 부르는 `runSeed`에는 넣지 않습니다.
// `runSeed`가 넣은 기관과 1·2차 담당자 계정이 있어야 합니다. 고정 ID와 `ON CONFLICT DO NOTHING`이라 이미 있는 행은 고치지 않습니다.

const CONSENTED_AT = new Date("2026-11-24T10:00:00+09:00");

export async function runLocalDemoRecipients({ db, cipher, logger }: SeedDeps): Promise<{ inserted: Record<string, number> }> {
  const phoneOf = (n: number) => `010-0000-${String(n).padStart(4, "0")}`;
  const rows = await Promise.all(
    SEED_LOCAL_DEMO.map(async (demo): Promise<typeof t.recipients.$inferInsert> => ({
      id: demo.recipientId,
      recipientCode: demo.recipientCode,
      name: demo.name,
      birthDate: "1944-01-01",
      gender: "F",
      addressRegion: "○○시 ○○동",
      addressDetailEnc: await cipher.encrypt("address", `○○아파트 ○○동 ○○호 (가상 주소 ${demo.no})`),
      phoneEnc: await cipher.encrypt("phone", phoneOf(10 + demo.no)),
      agencyId: SEED_IDS.agency,
      careGroup: "INTENSIVE",
      benefitType: "BASIC",
      isSpecializedSupport: false,
      serviceStartDate: "2026-11-24",
      emergencyContactsEnc: await cipher.encrypt(
        "contact",
        JSON.stringify([{ name: `가상연락처0${demo.no}`, relationship: "자녀", phone: phoneOf(20 + demo.no) }]),
      ),
      livingNotes: "가상 생활환경 메모",
      sleepStart: "22:00",
      sleepEnd: "06:00",
      collectionConsentedAt: CONSENTED_AT,
      healthConsentedAt: CONSENTED_AT,
      liveVideoConsentedAt: CONSENTED_AT,
      // 보호자 연결이 없는 대상자라 보호자 알림은 끕니다.
      isGuardianAlertEnabled: false,
      status: "ACTIVE",
    })),
  );

  const inserted = await db.transaction(async (tx) => {
    const recipients = await tx.insert(t.recipients).values(rows).onConflictDoNothing().returning({ id: t.recipients.id });
    const assignments = await tx
      .insert(t.recipientAssignments)
      .values(
        SEED_LOCAL_DEMO.flatMap((demo) => [
          { id: demo.assignments.first, recipientId: demo.recipientId, userId: SEED_IDS.users.careWorker, alertPriority: 1 },
          { id: demo.assignments.second, recipientId: demo.recipientId, userId: SEED_IDS.users.socialWorker, alertPriority: 2 },
        ]),
      )
      .onConflictDoNothing()
      .returning({ id: t.recipientAssignments.id });
    // 기존 시뮬레이터 기기(`seed.ts`)와 같은 모양입니다.
    const devices = await tx
      .insert(t.devices)
      .values(
        SEED_LOCAL_DEMO.map((demo) => ({
          id: demo.deviceId,
          recipientId: demo.recipientId,
          location: "OTHER" as const,
          label: "시뮬레이터",
          status: "ACTIVE" as const,
          tokenId: demo.tokenId,
          floorLineY: "0.8",
          appVersion: "0.1.0",
          isDemoModeAllowed: true,
          isSimulator: true,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: t.devices.id });
    return { recipients: recipients.length, recipient_assignments: assignments.length, devices: devices.length };
  });

  logger.info("로컬 시연용 가상 대상자를 넣었습니다", { inserted });
  return { inserted };
}
