# 백엔드 (서버)

| 폴더 | 내용 |
|---|---|
| `api/` | API, 인증·권한, 검토·승인 |
| `worker/` | 알림 체인 타이머, 푸시 발송, 보고서 생성·전달 |
| `dlq-handler/` | 발송 실패 시 119(모의) 전환과 Discord 알림 |

언어는 TypeScript(Node.js)입니다. 공용 코드는 `../packages/`에 둡니다.

필수 항목: `/health`, Swagger(API 문서), 모델 엔드포인트 환경변수.

## 워커 종류 (`WORKER_QUEUES`)

같은 `worker` 이미지를 환경변수 `WORKER_QUEUES`로 긴급 워커와 정기 워커로 나눠 띄웁니다. IAM 역할이 달라 자기 큐만 읽고 보냅니다(인프라 구성 3.17).

| 값 | 읽는 큐 | 켜는 것 | 필요한 큐 주소 | 아웃박스가 보내는 큐 |
|---|---|---|---|---|
| 비움 | 긴급 + 보고서(`S3_BUCKET`이 있을 때) | 지금 동작 그대로(로컬·시연) | 두 큐 모두 | 두 큐 |
| `emergency` | 긴급 | 체인 타이머·재확인, 푸시 발송, 119 접수, 기기 끊김 점검 | `SQS_EMERGENCY_QUEUE_URL` | 긴급 큐 |
| `report` | 보고서 | 문서 추출·일일 보고서 생성(`S3_BUCKET` 필수, 없으면 켜지지 않음) | `SQS_REPORT_QUEUE_URL` | 없음(다른 큐 행은 API 재발송이 보냄) |

- 그 밖의 값이면 키 이름과 허용값만 로그에 남기고 켜지지 않습니다.
- `/health`는 모든 종류에서 응답합니다.
- 코드: `worker/src/worker-queues.ts`(종류 해석), `worker/src/main.ts`(종류별로 켜기).

## DLQ 처리기가 다루는 큐

DLQ 처리기(`dlq-handler`)의 IAM 역할은 긴급 큐에만 보낼 수 있습니다(인프라 구성 3.17). 그래서 큐 주소는 `SQS_EMERGENCY_QUEUE_URL`만 읽고, 아웃박스 재발송도 긴급 큐 행만 보냅니다(#395). `SQS_REPORT_QUEUE_URL`이 없어도 켜지고, 있어도 쓰지 않습니다.

| 프로그램 | 필요한 큐 주소 | 아웃박스가 보내는 큐 |
|---|---|---|
| API | 긴급·보고서 | 두 큐(다른 프로그램이 보내지 않는 보고서 큐 행도 여기서 보냄) |
| 긴급 워커(`WORKER_QUEUES=emergency`) | 긴급 | 긴급 큐 |
| 정기 워커(`WORKER_QUEUES=report`) | 보고서 | 없음 |
| DLQ 처리기 | 긴급 | 긴급 큐 |

- 코드: `dlq-handler/src/outbox-runtime.ts`(큐 범위), `dlq-handler/src/main.ts`(켜기).
