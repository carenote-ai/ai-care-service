# 감사 로그 기록과 비상 기록 (F-OPS-05, #81)

다른 모듈은 감사 로그를 이 함수들로만 남깁니다. 수정·삭제 함수는 없습니다(표에도 DB 트리거가 막음).

## 기록

```ts
import { createAuditLog } from "@ai-care/shared";
import { createAuditStore } from "@ai-care/shared/db";

const audit = createAuditLog({ store: createAuditStore(db) }); // db는 Drizzle 클라이언트나 트랜잭션

await audit.record({
  action: "INCIDENT_ACTION_RECORDED", // actions.ts의 동작 코드. 대상 종류는 코드로 정해짐
  actor: { type: "USER", id: userId }, // 서버가 스스로 하는 동작은 { type: "SYSTEM" }
  targetId: incidentId,
  result: "SUCCESS",
  detail: { actionType: "DISPATCH" }, // ID·개수만. 이름·주소·전화번호 키나 전화번호 모양의 값은 던짐
  traceId,
});

// 일괄 승인 등은 건별로 한 줄씩. 한 번에 저장하고, 한 건이라도 틀리면 하나도 저장하지 않음
await audit.recordMany(reportIds.map((id) => ({ action: "REPORT_APPROVED", actor, targetId: id, result: "SUCCESS" })));
```

- `eventId`를 넘기면 같은 값으로 다시 불러도 한 줄입니다(`inserted: false`). 서버 없이 본 기록(`POST /offline-view-logs`, #123·#124)은 앱이 만든 `eventId`와 본 시각 `occurredAt`을 넘기고 `late: true`를 켭니다.
- 트랜잭션 안에서 남기려면 `createAuditStore(tx)`로 만듭니다.
- 개인정보가 든 `detail`은 저장하지 않고 `AuditDetailError`를 던집니다(메시지에는 값이 아니라 키 경로만).

## 비상 기록 (사건 대응 화면 `ST-020`)

주소·전화번호·실시간 열람과 자동 신고의 주소 복호화(`EMERGENCY_AUDIT_ACTIONS`)만 씁니다. 관리자 화면 동작은 타입으로도, 실행 중에도 거부합니다.

```ts
const address = await withEmergencyAudit({
  audit, logger,
  entry: { action: "INCIDENT_ADDRESS_VIEWED", actor, targetId: incidentId, traceId },
  timeoutMs,                         // 설정에서 읽은 값. 기본값 없음
  authorize: () => assertCanView(),  // 실패하면 던짐: 복호화·저장·비상 기록 없이 예외가 그대로 나감
  run: () => decryptAddress(),       // 권한 검사 뒤에만 실행
});
```

순서는 권한 검사 → `run`(복호화) → 감사 로그 저장 한 번입니다. 저장이 `timeoutMs` 안에 되지 않거나 실패하면 `run`의 결과를 그대로 돌려주고 서버 로그에 한 줄을 남깁니다.

```json
{"msg":"AUDIT_FALLBACK","eventId":"…","actorType":"USER","actorId":"…","action":"INCIDENT_ADDRESS_VIEWED","targetId":"…","occurredAt":"…","traceId":"…"}
```

"사건 진행 중과 조치 뒤 60분(연장 포함)에만" 쓰는 것은 부르는 쪽(#130 등 서비스 계층)이 정합니다.

## 비상 기록 옮기기 (운영팀, 14일 안)

```bash
pnpm --filter @ai-care/api audit:import-fallback <서버 로그 파일>...
```

운영은 api 이미지에서 `DB_URL`을 주고 `node dist/db/import-audit-fallback.js <파일>`. `occurred_at`은 본 시각 그대로이고 `detail`에 `lateRecorded`와 `lateRecordedAt`(옮긴 시각)이 들어갑니다. `event_id`가 같은 줄이 이미 있으면(저장이 늦게 된 경우 포함) 넣지 않아서 몇 번을 돌려도 한 줄입니다. 형식이 틀린 줄이 있으면 줄 번호와 칸 이름만 알리고 종료 코드 1로 끝납니다.
