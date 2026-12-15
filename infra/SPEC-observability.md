# Spec: observability (알림·대시보드·SLI·SLO)

## 목표

장애가 나면 **운영 채널에 알림이 오고, 대시보드에서 원인을 볼 수 있게** 합니다. 과정 필수 과제 R5(대시보드), R6(Alertmanager 규칙과 실제 동작), 산출물 O2(Grafana URL)를 채우고, R7(장애 재현)과 R9(절차 문서)의 바탕이 됩니다(`PLAN-remaining.md`).

- 근거: `../docs/04-infra/인프라_구성.md` 3.15(지표·알림 12개, 확정 사항), 과정 안내 4.1, `PLAN-remaining.md` R5·R6·R10~R12·D1·D2
- 이번 범위: Alertmanager → Discord, 지금 만들 수 있는 알림 규칙, Grafana CloudWatch 데이터소스와 대시보드, Grafana 알림(CloudWatch 지표), SLI·SLO 초안
- 범위 밖: 앱 `/metrics`가 필요한 규칙(#168 풀스택), PostgreSQL 데이터소스(R10, DB 계정 변경이라 따로), LiteLLM 지표(R11), 트레이싱(C3)

### 12/14 상태 (확인한 것)

| 항목 | 상태 |
|---|---|
| kube-prometheus-stack 94.4.2 | Prometheus·Alertmanager(v0.35.1)·Grafana 동작. 차트 기본 규칙 134개(PrometheusRule 30개) |
| Alertmanager 수신자 | ~~`"null"` 하나뿐~~ → **12/14 단계 1 완료:** `discord`·`discord-critical`(멘션)·`"null"`. 메시지는 한글 템플릿 `ko.tmpl`(deploy #40) |
| 지금 울리는 알림 | `Watchdog`(항상 울림, 점검용), `KubeCPUOvercommit`(warning) 2개 |
| Grafana 데이터소스 | Prometheus(차트 기본), Loki, **CloudWatch(12/14 추가, deploy #41, uid `cloudwatch`)**. 화면에서 따로 만든 데이터소스 `cloudwatch`(기본 리전 없음)가 하나 더 있어, 12/14 `default` 리전 조회 실패는 그쪽을 고른 탓이었음. 질의에는 `ap-northeast-2`를 직접 씀 |
| 대시보드 | 차트 기본 + **`ai-care 운영`(uid `ai-care-ops`, 12/14, deploy #42)** |
| ALB 지표 | CloudWatch `AWS/ApplicationELB`. ALB 이름이 `app/k8s-aicare-e74434316d/<매일 바뀌는 ID>`라 이름 앞부분은 그대로 |
| SNS 운영 메일(클러스터 밖) | 12/14 구독·시험 완료(ALARM·OK 메일) |

## 구성

```
[Prometheus 규칙(PrometheusRule)] ─▶ Alertmanager ─┬─ critical ─▶ Discord #ops-알림 (멘션)
                                                   ├─ warning  ─▶ Discord #ops-알림
                                                   └─ Watchdog·InfoInhibitor ─▶ "null"
[CloudWatch: ALB·SQS·RDS] ─▶ Grafana 데이터소스 ─┬─ 대시보드(필수 5지표, SLO)
                                                └─ Grafana 알림(11·12번) ─▶ Discord #ops-알림
[CloudWatch 경보·RDS 이벤트] ─▶ SNS ─▶ 운영 메일 (클러스터 밖, 완료)
```

### 파일 (ai-care-deploy)

| 파일 | 내용 |
|---|---|
| `charts-values/kube-prometheus-stack/values.yaml` | `alertmanager.config`(라우팅·수신자), `alertmanagerSpec.secrets`, Grafana CloudWatch 데이터소스, Grafana 알림 연락처 |
| `manifests/monitoring-base/discord-webhook.yaml` | ExternalSecret: Secrets Manager `discord/ops-webhook-url` → Secret `discord-ops-webhook` |
| `charts-values/kube-prometheus-stack/values.yaml` `additionalPrometheusRulesMap.ai-care` | 우리 규칙(아래 표의 "지금"). 차트가 PrometheusRule `kube-prometheus-stack-ai-care`를 만들어 CRD 순서 문제가 없음(deploy #39) |
| `manifests/monitoring-base/dashboards/ai-care-ops.json` + `configMapGenerator` | 대시보드. 라벨 `grafana_dashboard: "1"`로 sidecar가 읽음. 화면에서 고친 내용은 저장되지 않으니 JSON을 PR로 고침 |

웹훅 주소는 Git에 쓰지 않습니다. Alertmanager는 `webhook_url_file`(v0.27+)로 Secret 파일을 읽고, Grafana는 환경변수로 받습니다.

## 알림 대응표 (3.15의 12개 + 기본 규칙)

| # | 규칙 | 지표 출처 | 언제 | 보내는 곳 | 멘션 |
|---|---|---|---|---|---|
| 3 | Pod 재시작 반복(CrashLoopBackOff), OOMKilled | kube-state-metrics | **지금** | Alertmanager | - |
| 8 | 긴급 워커·DLQ 처리기 가용 Pod 0 | kube-state-metrics `kube_deployment_status_replicas_available` | **지금** | Alertmanager | ✅ |
| 9 | FE 응답 실패(가용 Pod 0) | kube-state-metrics | **지금** | Alertmanager | - |
| 11 | 긴급 큐 가장 오래된 메시지 60초 초과 | CloudWatch SQS | **지금** | Grafana 알림 (+SNS 메일은 완료) | ✅ |
| 12 | RDS 사용 불가, 연결 수 80%, CPU 90% 5분 | CloudWatch RDS | **지금** | Grafana 알림 (+SNS 메일은 완료) | ✅(사용 불가) |
| - | API 5xx 비율(SLO, 아래) | CloudWatch ALB | **지금** | Grafana 알림 | - |
| 7 | vLLM 실패 지속(대체 경로 전환) | LiteLLM 지표 | R11 뒤 | Alertmanager | - |
| 1 | API 오류율 5% 5분 | 앱 지표 | #168 뒤(그 전에는 위 ALB 5xx로 대신) | Alertmanager | - |
| 2 | 감지→1차 알림 p95 10초 | 앱 지표 | #168 뒤 | Alertmanager | ✅ |
| 5 | 푸시 발송 실패율 10% | 앱 지표 | #168 뒤 | Alertmanager | ✅ |
| 10 | 푸시 도착률 저하 | 앱 지표 | #168 뒤 | Alertmanager | ✅ |
| 4 | 카메라 heartbeat 끊김 | 카메라 지표 | 풀스택 지표 뒤 | Alertmanager | ✅ |
| 6 | 미디어 서버 다운 | LiveKit | LiveKit 뒤 | Alertmanager | - |
| 기본 | 차트 기본 규칙 134개 | - | **지금** | critical·warning을 Discord로, `Watchdog`·`InfoInhibitor`는 `"null"` | critical만 |

- 멘션은 3.15 확정 사항의 긴급 규칙(2·4·5·8·10·11·12번)에만 붙입니다
- 묶기·기다리기(강의 D35): `group_by: [alertname, namespace]`, `group_wait: 30s`, `group_interval: 5m`, `repeat_interval: 4h`. critical이 울리면 같은 대상의 warning은 차트 기본 `inhibit_rules`가 누름
- 밤 삭제 동안은 클러스터가 없어 Alertmanager·Grafana 알림이 오지 않습니다. 그 시간은 SNS 메일 경로만 남습니다

## 대시보드

`ai-care 운영` 대시보드 하나에 아래를 둡니다. 시간대 Asia/Seoul.

| 줄 | 패널 | 출처 |
|---|---|---|
| 필수(과정 4.1) | 요청량, 응답 시간 p50·p95, 오류율(5xx), 호스트별(`carenote-ai.cloud`, `admin`, API) | CloudWatch ALB `RequestCount`, `TargetResponseTime`, `HTTPCode_Target_5XX_Count`, `HTTPCode_ELB_5XX_Count`. 대상 그룹 차원으로 fe·api를 나눔 |
| 필수 | CPU, Memory (네임스페이스·Deployment별) | Prometheus(cAdvisor, kube-state-metrics) |
| SLO | 이번 기간 가용성·지연 SLI, 남은 에러 버짓 | 위 ALB 지표 |
| 긴급 경로 | 긴급 큐·긴급 DLQ 가장 오래된 메시지 나이, 메시지 수, 긴급 워커·DLQ 처리기 가용 Pod | CloudWatch SQS, kube-state-metrics |
| DB | RDS 연결 수, CPU, 사용 가능 저장 공간 | CloudWatch RDS |
| 로그 | 최근 오류 로그(app 네임스페이스) | Loki |

- ALB·대상 그룹 ID는 매일 바뀌므로 CloudWatch `REMOVE_EMPTY(SEARCH(...))`로 찾습니다. 대상 그룹은 `TargetGroup=k8s-app-api`처럼 앞부분으로 거릅니다(따옴표 없이)
- CPU·Memory는 Pod별입니다. worker-emergency·worker-regular의 컨테이너 이름이 둘 다 `worker`라 컨테이너별로 묶으면 합쳐집니다
- 서비스 지표(체인 단계별·119 자동 신고 건수)는 R10(PostgreSQL 데이터소스)에서 줄을 더합니다
- 심사용 공개 대시보드(O2 제출 URL): Viewer 계정 대신 **공개 대시보드**(Share externally)로 `ai-care-ops` 하나만 로그인 없이 공개합니다(12/15 사용자 결정). 공개 화면은 그 대시보드의 패널 쿼리만 실행하고, 다른 대시보드·API·데이터소스 직접 조회는 401입니다. 설정은 Grafana DB(RDS)에 있어 원복 뒤에도 남고, admin이 API(`POST /api/dashboards/uid/ai-care-ops/public-dashboards`)로 만들었습니다. 심사가 끝나면 끕니다

## SLI·SLO 초안 (강의 D26)

측정 구간은 **클러스터가 켜진 시간(매일 08:30~23:59)**만입니다. 밤 삭제는 계획된 중지라 장애로 세지 않습니다.

| SLI | 정의 | SLO(내부 목표) | 근거 |
|---|---|---|---|
| 가용성 | (전체 요청 − 5xx 응답) ÷ 전체 요청. ALB의 대상 5xx + ALB 자체 5xx | **99.5%** (7일) | 켜진 시간 7일 ≈ 108시간 → 에러 버짓 약 33분 |
| 지연 | API 요청의 `TargetResponseTime` p95 | **1초 이하**인 5분 구간이 95% 이상 (7일) | 담당자 앱 화면이 느려지지 않는 선. 실측 뒤 조정 |
| 긴급 경로 신선도 | 긴급 큐 가장 오래된 메시지 나이 ≤ 60초인 1분 구간 비율 | **99.9%** (7일) | 3.15 11번 기준과 같음 |
| (나중) 감지→1차 알림 | p95 | 10초 이하 | 3.15 2번. 앱 지표(#168) 뒤 |

- SLA: 실제 고객 계약이 없으므로 "고객에게 약속한다면"의 형식으로 둡니다. SLO보다 느슨하게(가용성 99.0%) 잡고, 어겼을 때 하는 일(사후 보고서 공유 등)을 적습니다. 열린 질문 2
- 에러 버짓을 다 쓰면: 새 기능 배포를 멈추고 원인 수정과 사후 보고서(강의 D38)를 먼저 합니다

## 순서

| 단계 | 내용 | 끝났다는 근거 | 목표일 |
|---|---|---|---|
| 1 | Discord 웹훅 Secret, Alertmanager 라우팅·수신자, 규칙 3·8·9 | 일부러 긴급 워커를 0으로 줄여 Discord 멘션 알림이 오고, 되돌리면 해결 알림이 옴 | ✅ 12/14 |
| 2 | Grafana CloudWatch 데이터소스, 대시보드, SLO 패널 | `grafana.carenote-ai.cloud`에서 대시보드가 다음 날에도 그대로 열림 | ✅ 12/15 |
| 3 | Grafana 알림 11·12·API 5xx, 심사용 공개 대시보드 | 시험 알림이 Discord에 옴, 로그인 없이 공개 URL이 열리고 다른 화면은 막힘 | ✅ 12/14 알림, ✅ 12/15 공개 대시보드 |
| 4 | 알림 목록과 대응 방법 통합 문서(`docs/04-infra/`). 알림별 확인 명령·판단 기준, 자주 울리는 기본 규칙 설명, `amtool silence` 사용법, 메시지 읽는 법, 장애 시험 절차 | 문서만 보고 알림 하나를 처리할 수 있음 | ✅ 12/15 `docs/04-infra/알림_대응_안내.md` |

## 명령

```bash
# ai-care-deploy: 렌더링·스키마 검사
helm template kube-prometheus-stack prometheus-community/kube-prometheus-stack --version 94.4.2 \
  -f charts-values/kube-prometheus-stack/values.yaml | kubeconform -kubernetes-version 1.36.0 -strict -ignore-missing-schemas
kubectl kustomize root/eks >/dev/null

# 규칙 문법 (promtool은 Prometheus Pod 안에 있음)
kubectl -n monitoring exec sts/prometheus-kube-prometheus-stack-prometheus -c prometheus -- promtool check rules /etc/prometheus/rules/...

# Alertmanager 설정과 현재 알림
kubectl -n monitoring exec alertmanager-kube-prometheus-stack-alertmanager-0 -c alertmanager -- amtool alert query --alertmanager.url=http://localhost:9093
```

## 경계

- 항상: 웹훅 주소·비밀번호는 Secrets Manager → ESO로만, 규칙·대시보드는 Git, 알림에 사건 ID·개인정보를 넣지 않음, 알림은 운영 채널(`#ops-알림`)로만
- 먼저 묻기: Secrets Manager 값 입력, 장애 시험(Pod 수 줄이기), 멘션 대상
- 절대 안 함: 고객·모의 119 채널로 알림 보내기, 웹훅 주소를 Git·이슈·채팅에 쓰기, Grafana를 로그인 없이 공개

## 완료 조건

- [x] Alertmanager 수신자가 Discord이고, `Watchdog`은 보내지 않음 (12/14, `amtool config routes`)
- [x] 규칙 3·8·9가 Prometheus에 올라가 있음(`promtool` 통과) (12/14)
- [x] 일부러 만든 장애 1건이 Discord 멘션 알림으로 오고, 해결 알림도 옴(화면 기록, R6) (12/14: 긴급 워커 0 → 11:36 멘션 알림, 원복 → 11:41 해결 알림)
- [x] 대시보드에 필수 5지표(요청량, 응답 시간, 오류율, CPU, Memory)가 보임(R5) (12/14, `/d/ai-care-ops`)
- [x] destroy → apply 뒤에도 대시보드·데이터소스가 그대로 있음(Git에서 복원) (12/15: 08:54 infra-up 뒤 ConfigMap·데이터소스 복원, 화면 확인, 알림 평가 오류 0건)
- [x] Grafana 알림 11·12번 시험 알림이 Discord에 옴 (12/14: 규칙 5개 Normal, `discord-ops` Test 수신. 쿼리에 `statistic` 칸이 없어 06:24~08:48 평가 오류 → ai-care-deploy#46으로 수정)
- [x] 심사용 공개 대시보드 URL이 로그인 없이 열림, 다른 대시보드·API는 401(O2) (12/15: 패널 16개 표시, `/api/search`·`/api/ds/query` 401)
- [x] 열린 질문 1~4 결정 (12/14)
- [x] SLI·SLO 패널이 보임, SLA 문서 작성 (12/15: 패널 확인, `docs/04-infra/SLO_SLA.md`)
- [x] 알림 목록·대응 방법 통합 문서 작성(단계 4) (12/15: `docs/04-infra/알림_대응_안내.md`, 문서의 명령은 운영 클러스터에서 실행해 확인)

## 열린 질문 (12/14 모두 결정)

1. ~~SLO 숫자~~ → **12/14 결정:** 가용성 99.5%, 지연 p95 1초 이하 구간 95%, 긴급 경로 99.9%(모두 7일). 1주 실측 뒤 조정합니다
2. ~~SLA 형식~~ → **12/14 결정:** "고객에게 약속한다면" 문서로 둡니다. 가용성 99.0%, 어기면 사후 보고서를 공유합니다
3. ~~멘션 대상~~ → **12/14 결정:** Discord 운영 역할을 만들어 그 역할만 부릅니다. 역할 생성은 사람이 하고, 역할 ID는 비밀이 아니라 Git에 씁니다
4. ~~차트 기본 규칙~~ → **12/14 결정:** critical·warning 모두 보내고 `Watchdog`·`InfoInhibitor`는 보내지 않습니다. 시끄러우면 그때 줄입니다
