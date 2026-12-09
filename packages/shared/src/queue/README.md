# 아웃박스와 SQS (`@ai-care/shared/queue`)

명세 F-NTF-01의 공통 함수입니다. API·워커·DLQ 처리기가 같은 코드를 씁니다. 새로 같은 일을 하는 코드를 만들지 않습니다.

| 파일 | 하는 일 |
|---|---|
| `envelope.ts` | 공통 봉투(규약 6-1) 만들기. 계약 스키마로 검사하고, 개인정보로 보이는 키와 큐에 맞지 않는 종류를 막음 |
| `outbox.ts` | 상태 변경과 같은 트랜잭션에 아웃박스 행 저장(`transaction`·`createOutboxContext`), 커밋 직후 발행(`publishNow`), 재발송(`republishDue`·`startRepublisher`) |
| `sqs.ts` | SQS 클라이언트와 발행·수신·삭제. 발행 제한시간은 `outbox.publish_timeout_sec`, SDK 자체 재시도 0, 수신은 롱 폴링 |
| `consumer.ts` | 처리 순서 ① 외부 호출 ② 업무 기록과 중복 방지 키(한 트랜잭션) ③ 삭제. `processQueueMessage` |
| `chain-guard.ts` | 단계 발송은 보내기 전에 사건 상태를 봄(`shouldProcess`에 넘김) |
| `general-notification.ts` | 일반 알림 요청 함수 `requestGeneralNotification` |
| `runtime.ts` | 프로그램 기동 때 부르는 `startOutboxRuntime`(DB·SQS 연결과 재발송 시작) |

## 쓰는 법

```ts
// 상태 변경과 메시지를 한 트랜잭션으로 저장하고, 커밋하면 바로 SQS로 보낸다
await outbox.transaction(async (ctx) => {
  await ctx.tx.update(/* 상태 변경 */);
  await ctx.enqueue({ queue: "EMERGENCY", message: createEnvelope({ type, idempotencyKey, traceId, incidentId, payload }) });
});

// 일반 푸시는 이 함수만 부른다 (알림 행과 아웃박스를 함께 만든다)
await outbox.transaction((ctx) => requestGeneralNotification(ctx, { userId, type: "REPORT_PENDING", reference: { kind: "report", id }, traceId }));
```

호출한 쪽이 트랜잭션을 직접 관리하면 `createOutboxContext(tx)`로 만들고, 커밋한 뒤 `outbox.publishNow(ctx.pendingIds)`를 부릅니다.

## 재발송이 같은 행을 동시에 집지 않는 방법

`SELECT … FOR UPDATE SKIP LOCKED`로 행을 잠근 채 발행하고 같은 트랜잭션에서 보냄 표시를 합니다. 다른 프로그램이 잠근 행은 건너뛰고, 프로그램이 죽으면 잠금은 저절로 풀립니다. "만든 지 N초"는 DB 시각(`now()`)으로 잽니다. 커밋 직후 발행은 잠그지 않습니다. 발행 제한시간이 재발송 기준보다 짧아서(`createOutbox`가 확인) 첫 발행이 끝나기 전에 재발송이 집지 않습니다.

## 시험

`TEST_DB_URL` 없이 `pnpm verify`를 돌리면 DB 없이 도는 시험(봉투, 가짜 SQS 서버로 제한시간·재시도 없음·롱 폴링)만 돕니다. DB가 필요한 시험(`*.db.test.ts`)은 `TEST_DB_URL`이 있을 때만 돌고, 루트의 `pnpm verify`·`pnpm test`에도 이 값이 넘어갑니다(`turbo.json`의 `test.env`). 루트에서 DB 시험까지 돌릴 때는 `TEST_DB_URL=… pnpm test --concurrency=1`로 패키지를 하나씩 돌립니다. 여러 패키지의 DB 시험이 같은 Postgres에서 동시에 돌면 시간 초과로 실패할 수 있습니다. `pnpm verify -- --concurrency=1`은 인자가 마지막 `pnpm build`에만 붙어 시험에는 적용되지 않습니다. 방법은 `packages/shared/db/README.md`입니다. 로컬 큐(ElasticMQ)로 한 바퀴 도는 시험은 `TEST_SQS_ENV_FILE=../../infra/local/.env.example`을 더하면 돕니다.
