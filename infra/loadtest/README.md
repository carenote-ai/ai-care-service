# 긴급 워커 부하 시험

동시 낙상 N건에서 1차 알림이 10초 안에 나가는지, 누락·중복·DLQ가 0인지 잽니다. 실제 SQS를 쓰고 **FCM은 모의**입니다. 결과를 옮길 때 이 사실과 목표에 못 미친 결과를 함께 적습니다.

결과: [RESULTS.md](RESULTS.md)

## 재는 것

- 구간: 사건 시각부터 가짜 FCM이 받아들인 시각까지. 감지 폰에서 API까지와 실제 폰의 수신은 빠집니다.
- 낙상 1건은 푸시 여러 건입니다(1차 담당자 1건 + 보호자 수). `falls`와 `pushPerSec`을 따로 적습니다.
- `missing`·`duplicated`·`failed`·`dlq`가 모두 0이고 중간에 멈추지 않아야 `isCorrect`가 참입니다. 하나라도 어긋나면 처리량과 상관없이 실패입니다.
- 1차 알림이 나간 사건은 도구가 닫아 2차·119로 이어지지 않게 합니다. 푸시가 많이 늦으면 앱의 20초 타이머로 2차 알림이 생기고 `step2`에 셉니다.
- 푸시 지연 `real`은 운영 로그 79건(2026-12-15~24: 중앙값 250ms, p95 478ms, 최대 680ms)에 맞춘 분포입니다.
- 푸시 지연 5초는 워커의 발송 제한시간(5초)에 걸려 전부 실패합니다. 처리량은 1초와 4초로 재고, 5초는 실패 처리 시험으로만 씁니다.

## 로컬 (도구 확인용. 속도는 발표에 쓰지 않음)

```bash
docker build -f backend/worker/Dockerfile -t ai-care-worker:loadtest .
docker build -f backend/api/Dockerfile -t ai-care-api:loadtest .
infra/loadtest/local.sh up
infra/loadtest/local.sh run --falls 10
infra/loadtest/local.sh down
```

`--break drop`과 `--break dup`은 일부러 누락·중복을 만듭니다. 둘 다 `isCorrect: false`로 끝나야 도구가 정상입니다. `drop` 뒤에는 열린 사건이 남으므로 `up`을 다시 합니다.

## 클러스터 (사용자 승인 뒤에만)

1. `terraform/`에서 `init`, `plan`, `apply` (SQS 2개, IAM 역할과 정책, Pod Identity 연결)
2. `cluster.sh up` → `cluster.sh run --falls 10` → 50, 100, 200 순서로 늘림
3. `cluster.sh down` → `terraform destroy` → `cluster.sh left`에 시험용 이름이 하나도 없는지 확인

- 시험용 DB는 운영 RDS 안의 별도 DB `loadtest`입니다. 계정 연결 상한은 20개이고, RDS 전체 연결이 두 번 연속 65개 이상이면 도구가 새 사건 넣기를 멈춥니다. CPU와 디스크는 운영과 나눠 씁니다.
- 운영 큐, FCM 키, Discord 주소, KMS 권한은 시험용 Pod에 없습니다. 큐나 DB 이름이 시험용이 아니면 도구가 시작하지 않습니다.
- 운영 워커와 다른 점: 트레이스를 보내지 않고, Valkey는 네임스페이스 안의 Pod입니다.
