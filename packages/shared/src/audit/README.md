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

주소·전화번호·실시간 열람, 자동 신고의 주소 복호화, 조치 저장(`INCIDENT_ACTION_RECORDED`, #108. 저장이 실패해도 조치를 막지 않음)(`EMERGENCY_AUDIT_ACTIONS`)만 씁니다. 관리자 화면 동작은 타입으로도, 실행 중에도 거부합니다.

```ts
import { createFallbackOpsAlert, emergencyAuditPolicyFromConfig, withEmergencyAudit } from "@ai-care/shared";

// 기동 때 한 번. config는 loadConfigForStartup()이 돌려준 설정, sendOpsAlert는 기동 때 만든 운영 알림 함수(createOpsAlerter)
const policy = emergencyAuditPolicyFromConfig(config); // { timeoutMs: audit.fallback_save_timeout_sec × 1000, alertIntervalMin: audit.fallback_alert_interval_min }
const onFallback = createFallbackOpsAlert({ sendOpsAlert, logger, intervalMin: policy.alertIntervalMin });

const address = await withEmergencyAudit({
  audit, logger,
  entry: { action: "INCIDENT_ADDRESS_VIEWED", actor, targetId: incidentId, traceId },
  timeoutMs: policy.timeoutMs,       // 필수 인자. 기본값 없음. 설정은 초 단위이고 이 인자는 밀리초
  authorize: () => assertCanView(),  // 실패하면 던짐: 복호화·저장·비상 기록 없이 예외가 그대로 나감
  run: () => decryptAddress(),       // 권한 검사 뒤에만 실행
  onFallback,                        // 비상 기록이 남을 때만 부름. 기다리지 않음
});
```

순서는 권한 검사 → `run`(복호화) → 감사 로그 저장 한 번입니다. 저장이 `timeoutMs` 안에 되지 않거나 실패하면 `run`의 결과를 그대로 돌려주고 서버 로그에 한 줄을 남깁니다.

`timeoutMs`는 필수 인자이고 코드에 기본값을 두지 않습니다. 값은 설정 `audit.fallback_save_timeout_sec`(명세 2초, 초 단위)에서 읽어 밀리초로 바꿔 넘깁니다(`emergencyAuditPolicyFromConfig`가 해 줍니다). 부르는 쪽(#130 등)이 설정을 직접 읽어 `* 1000`을 해도 같습니다. 이 규칙은 보안 확인 12/9(#308 S12)입니다.

```json
{"msg":"AUDIT_FALLBACK","eventId":"…","actorType":"USER","actorId":"…","action":"INCIDENT_ADDRESS_VIEWED","targetId":"…","occurredAt":"…","traceId":"…"}
```

"사건 진행 중과 조치 뒤 60분(연장 포함)에만" 쓰는 것은 부르는 쪽(#130 등 서비스 계층)이 정합니다.

### 운영 알림 (Discord, 사건 번호만)

`onFallback`을 넘기면 비상 기록이 남을 때 운영 알림 함수(`ops-alert`, 종류 `AUDIT_EMERGENCY_RECORD`)로 사건 번호만 알립니다. 알림 내용은 종류, 사건 번호, 사유 코드(`AUDIT_SAVE_FAILED` 또는 `AUDIT_SAVE_TIMEOUT`)뿐이고 이름·주소·전화번호, 누가 무엇을 봤는지는 싣지 않습니다.

- 같은 장애 동안 `audit.fallback_alert_interval_min`(명세 10분)에 한 번만 보냅니다. 시계를 이 간격으로 나눈 구간을 `discriminator`로 넘겨, 같은 사건·같은 구간의 알림은 중복 방지 키로 한 번만 나갑니다. 구간 경계를 걸치면 간격보다 짧게 두 번 갈 수 있고, 사건이 다르면 번호가 달라 각각 갑니다. 비상 기록 로그 줄은 알림과 상관없이 호출마다 남습니다.
- 알림은 기다리지 않습니다. 알림 함수가 실패하거나 오래 걸리거나 던져도 `withEmergencyAudit`의 결과는 그대로 돌아오고, 처리 실패는 값 없이 경고 로그(`비상 기록 알림 처리에 실패함`)로만 남습니다.
- 운영 알림 함수와 전달 수단(Discord 웹훅, 가짜 구현)을 기동 때 만들어 넘기는 일은 처음 쓰는 이슈가 합니다. 이 PR은 실제 Discord로 보내지 않고 시험은 가짜 전달 수단만 씁니다.

## 비상 기록 옮기기 (운영팀, 14일 안)

```bash
pnpm --filter @ai-care/api audit:import-fallback <서버 로그 파일>...
```

운영은 api 이미지에서 `DB_URL`을 주고 `node dist/db/import-audit-fallback.js <파일>`. 누가·언제·어떻게(Loki에서 꺼내기 포함)는 `docs/04-infra/알림_대응_안내.md` 5.5절. `occurred_at`은 본 시각 그대로이고 `detail`에 `lateRecorded`와 `lateRecordedAt`(옮긴 시각)이 들어갑니다. `event_id`가 같은 줄이 이미 있으면(저장이 늦게 된 경우 포함) 넣지 않아서 몇 번을 돌려도 한 줄입니다. 형식이 틀린 줄이 있으면 줄 번호와 칸 이름만 알리고 종료 코드 1로 끝납니다.
