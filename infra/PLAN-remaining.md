# 인프라 남은 작업 전체 목록과 4·5주차 계획 (초안, 12/11)

- 기준: `docs/01-planning/과정_안내_노션_요약.md`의 4.1 인프라 과제와 6장 심사 기준, 강의자료 D16~D45의 실습 주제, 12/11 실제 구축 상태(클러스터·저장소 확인)
- 상태 표기: ✅ 끝(근거 있음) · 🟡 일부 · ❌ 안 함 · ⏸ 다른 팀 대기
- 등급: **필수** = 과정 필수 과제·필수 산출물 · **필수(SRE)** = 사용자가 반드시 실습하기로 한 강의 내용 · **선택** = 과정 선택 예시·강의 심화
- 각 모듈의 결정과 완료 조건은 `infra/SPEC-<모듈>.md`에 둡니다. 이 문서는 무엇이 남았는지와 순서만 봅니다.

## 1. 한눈에

| 등급 | 끝 | 남음 |
|---|---|---|
| 필수 | K8s 배포·자원·상태 확인, 빌드·배포 자동화(GitHub Actions + ArgoCD), 매일 destroy→apply 복구 | 대시보드, Alertmanager 알림 실제 동작, 장애 재현·원인 분석·자동 복구, 롤백 검증, 보안 개선 재검증, 문서·보고서 3종 |
| 필수(SRE) | Loki 로그 | SLI·SLO·에러 버짓·SLA, 알림 라우팅, Runbook, Postmortem |
| AIOps | AWS Budgets | 이상 탐지(z 점수), 추세 예측, Webhook 자동 대응, (선택) LLM 알림 요약 |
| 선택 | ArgoCD GitOps, KEDA 확장, GPU vLLM + 대체 경로 | 부하 시험·HPA 분석, 트레이스, Canary, LiveKit, MLOps |

가장 큰 빈칸은 **관측·알림**입니다. Alertmanager 수신자가 `null`이라 지금 장애가 나도 아무 데도 알림이 가지 않고, 대시보드는 차트 기본 대시보드뿐입니다. 장애 재현·SLO·Runbook·보고서가 모두 이 위에 올라가므로 가장 먼저 합니다.

## 2. 과정 필수 과제 (4.1)

| # | 과제 | 상태 | 근거 / 남은 것 |
|---|---|---|---|
| R1 | Docker 이미지 → K8s 배포, 외부 API 동작 | ✅ | 앱 23개 Synced/Healthy, 공개 주소 200 (SPEC-apps, 12/11) |
| R2 | CPU·Memory 자원 설정, 상태 확인(probe) | ✅ | 모든 서비스 requests·limits·probe (SPEC-apps) |
| R3 | 이미지 빌드·배포 자동화 | ✅ | `build.yml` → ai-care-deploy 태그 커밋 → ArgoCD (SPEC-ci, #507) |
| R4 | 변경 배포와 **오류 시 롤백 절차 검증** | ❌ | 기록 없음. 잘못된 이미지 태그 배포 → `git revert` → ArgoCD 원복을 시연하고 시간·화면을 남김 (강의 D44) |
| R5 | 요청량·응답 시간·오류율·CPU·Memory **Grafana 대시보드** | ❌ | 앱 `/metrics` 없음(#168 풀스택 ⏸). 1단계는 ALB CloudWatch 지표(요청 수, `TargetResponseTime` p50·p95, 5xx)로 채움. Grafana는 이미 CloudWatch 읽기 권한 있음 |
| R6 | **Alertmanager 규칙 1개 이상 + 실제 동작** | ❌ | 수신자 `null`. Discord 운영 채널 연결(`discord/ops-webhook-url` 보관함 있음) + 긴급 규칙 |
| R7 | **장애 1개 이상 재현**, 로그·메트릭 원인 분석, K8s 자동 복구 검증 | ❌ | 인프라 구성 5장 후보 7개 중 2개. 실제로 겪은 vLLM 기동 실패 2건(12/11)도 원인 분석 사례로 씀 |
| R8 | 보안 취약점·요구사항 **1건 이상 개선·재검증** | 🟡 | #336(KMS Encrypt 권한) 권한은 #350으로 적용, AWS 119 접수 성공 근거와 문서 표 갱신 남음. 보안팀 S10(Trivy·설정 점검) 재검증 요청 필요 |
| R9 | 배포·모니터링·알림·장애 대응·복구 **절차 문서화** | ❌ | Runbook(알림별) + 운영 절차 문서 |
| O1 | 산출물: 인프라 코드 저장소 URL + README | 🟡 | ai-care-service `infra/`, ai-care-deploy README 있음. 모니터링·알림 설정 추가 후 README 갱신 |
| O2 | 산출물: **Grafana 통합 관측 대시보드 URL** | ❌ | R5 + 심사용 읽기 전용 계정(인프라 구성 3.15) |
| O3 | 산출물: **운영 및 장애 대응 보고서** | ❌ | 구성·운영 기준, 배포·롤백·장애 대응 절차, 장애 재현과 원인 분석·개선 결과 |

## 3. SRE 실습 (강의 → 우리 서비스 적용)

| # | 강의 | 적용할 것 | 등급 | 상태 |
|---|---|---|---|---|
| S1 | D26 SLI·SLO | SLI 선정(가용성, 응답 시간, 긴급 알림 지연), SLO 목표, **에러 버짓**, burn rate 알림, **SLA 초안**(고객 약속 = SLO보다 느슨하게) | 필수(SRE) | ❌ |
| S2 | D27 PromQL·Exporter | SLI를 PromQL·CloudWatch 쿼리로 계산하는 recording rule | 필수(SRE) | ❌ |
| S3 | D32 Grafana·알림 | 대시보드 코드화(ConfigMap JSON), Grafana 알림(긴급 큐 적체·RDS) | 필수 | ❌ |
| S4 | D35 알림 피로·라우팅 | severity별 라우팅, `group_by`·`group_wait`, inhibit(노드 다운 시 Pod 알림 억제), 긴급만 멘션 | 필수(SRE) | ❌ |
| S5 | D36 Runbook·온콜 | 알림마다 Runbook 링크(`runbook_url` annotation), 확인 순서·명령·복구 | 필수(SRE) | ❌ |
| S6 | D38 Postmortem·RCA | 5 Whys, 타임라인, 액션 아이템. 첫 사례: 12/11 vLLM 기동 실패 2건 | 필수(SRE) | ❌ |
| S7 | D39 Chaos·자동 복구 | 정상 상태 정의 → 장애 주입(Pod 삭제, 노드 drain) → 중단 조건 → 자동 복구 확인. R7과 같은 작업 | 필수 | ❌ |
| S8 | D44 승인·롤백 | R4와 같은 작업 | 필수 | ❌ |
| S9 | D45 E2E·재해 복구 | 매일 destroy→apply가 곧 DR 실증. 복구 시간(RTO) 측정 기록만 남김 | 필수(SRE) | 🟡 매일 실행 중, 기록 없음 |
| S10 | D24 p95 부하 시험 | k6 등으로 API p95 측정, SLO 검증, KEDA 확장 전후 비교 | 선택(과정 선택 "HPA 분석") | ❌ |
| S11 | D29 Loki | 구조화 로그·LogQL로 장애 원인 찾기 | 필수(R7에 씀) | ✅ 수집 동작 |
| S12 | D30 Tracing | Tempo + OTel, 지표↔로그↔트레이스 연계 | 선택 | ❌ 앱 OTel SDK 필요(풀스택) |
| S13 | D34 추세 예측 | 4절 AIOps A2로 옮김 | - | - |
| S14 | D33 이상 탐지 | 4절 AIOps A1로 옮김 | - | - |
| S15 | D37 Webhook 자동 대응 | 4절 AIOps A3로 옮김 | - | - |
| S16 | D43 Blue/Green·Canary | Argo Rollouts로 api Canary | 선택 | ❌ |
| S17 | D28 GPU·vLLM 지표 | vLLM `/metrics`(TTFT·대기열), DCGM | 선택(GPU는 평가 제외) | ❌ |

## 4. AIOps (강의 교과목 06 「AIOps 기반 장애 대응」, D33~D39)

교과목 06이 통째로 AIOps입니다. 3절의 알림 라우팅(S4)·Runbook(S5)·Postmortem(S6)·Chaos(S7)도 이 교과목이고, 아래는 "기계가 먼저 알아채고 먼저 움직이는" 부분입니다.

| # | 강의 | 적용할 것 | 등급 | 상태 |
|---|---|---|---|---|
| A1 | D33 이상 탐지 | 고정 기준과 **평소 기준(z 점수)** 함께 쓰기. PromQL `avg_over_time`·`stddev_over_time`으로 요청량·오류율·응답 시간이 평소에서 3σ 넘게 벗어나면 알림. 헛알림·놓침을 장애 재현 때 비교. AWS Cost Anomaly Detection(무료)으로 비용 이상도 감시 | 필수(SRE) | 🟡 AWS Budgets만 |
| A2 | D34 추세 예측 | `predict_linear`로 Prometheus 디스크(18GB 한도)·Pod 메모리가 몇 시간 뒤 한도에 닿는지 미리 알림 | 필수(SRE) | ❌ |
| A3 | D37 Webhook 자동 대응 | Alertmanager webhook → 응답기(k8s Deployment)가 정해진 알림에만 안전한 조치(예: 멈춘 워커 `rollout restart`)를 하고 결과를 Discord에 남김. 중복 제거, 조치 횟수 제한, 사람이 끌 수 있는 스위치 | 필수(SRE) | ❌ |
| A4 | S05 AIOps (확장) | 알림이 오면 응답기가 Loki 최근 로그와 지표를 모아 LiteLLM `report` 모델로 "무엇이 왜 의심되는지" 요약해 Discord에 붙임. 판단은 사람이 함 | 선택 | ❌ |

## 5. 프로젝트 설계상 남은 것

| # | 항목 | 등급 | 상태 / 조건 |
|---|---|---|---|
| P1 | observability 12개 알림 중 앱 지표 필요한 1·2·5·10번 | 필수(설계) | ⏸ #168 앱 `/metrics` |
| P2 | LiveKit 미디어 서버(EIP, media 노드, TURN) | 선택(P1 기능) | ❌ 풀스택 #185 대기. 12/14 LTE 판단 여부를 팀장과 확인 |
| P3 | 보안 개선: NetworkPolicy, IMDSv2 hop 1, S3 버킷 정책, CI Trivy 단계 | R8 후보 | ❌ (non-root·readOnly는 적용됨) |
| P4 | MLOps `ml-filter` | 선택 | 12/17 멘토링 뒤 착수 결정, 풀스택 #201~#203 ⏸ |
| P5 | `infra-skip` 시험 | 필수(SPEC-ci) | ❌ 낮에 실행 후 수동 삭제 |
| P6 | 발표 전날 예약 삭제 중지, 시연 리허설, 비용 정리 | 필수(5주차) | ❌ |

## 6. 우선순위

1. **관측 기반(R5·R6·S3·S4):** 이게 없으면 장애 재현도 SLO도 증거를 남길 수 없습니다.
2. **SLI·SLO·에러 버짓(S1·S2):** 대시보드와 알림 기준이 SLO에서 나오므로 1과 같은 주에 정합니다.
3. **장애 재현·자동 복구·롤백(R4·R7·S7·S8)** + Runbook(S5)·Postmortem(S6).
4. **AIOps(A1·A2·A3):** 이상 탐지·추세 예측 규칙은 1의 알림 위에 규칙만 더하면 되고, 자동 대응은 장애 재현 때 함께 시연합니다.
5. **보안 재검증(R8)** — 보안팀 일정에 맞춤.
6. **보고서·산출물(R9·O1~O3)** — 3·4의 결과로 씀.
7. 선택: 부하 시험·KEDA 분석(S10) → LLM 알림 요약(A4) → Canary(S16) → 트레이스(S12, 풀스택 준비 시) → LiveKit(P2, 결정 시) → MLOps(P4, 결정 시)

## 7. 다음 주 실행 계획 (12/14 월 ~ 12/18 금)

| 날짜 | 할 일 | 끝났다는 근거 |
|---|---|---|
| 12/14 월 | `SPEC-observability.md`(1단계 범위 + SLI·SLO·에러 버짓·SLA 초안) 작성·승인. 09:30 전체 회의에서 LiveKit 12/14 판단 여부와 #168 일정 확인 | 스펙 PR 병합 |
| 12/15 화 | Alertmanager → Discord 연결, 라우팅(severity·group·inhibit), 긴급 규칙 4개(Pod 재시작·OOM, 긴급 워커·DLQ 처리기 가용 0, FE 실패, 노드 다운). **오후 인프라 강사 피드백에 SLO 초안 가져감** | 일부러 Pod를 죽여 Discord에 알림이 오는 화면 |
| 12/16 수 | 대시보드(필수 5지표 + SLO·에러 버짓 패널), Grafana 알림(긴급 큐 적체·RDS), 심사용 읽기 전용 계정. **자정 2차 멘토링 자료 업로드** | 대시보드 URL, 알림 시험 기록 |
| 12/17 목 | 장애 재현 1(API·긴급 워커 Pod 삭제 → 자동 복구, 알림·대시보드 증거) + 롤백 검증(잘못된 태그 → `git revert`). 14:00 2차 멘토링 | 재현 기록, 롤백 소요 시간 |
| 12/18 금 | Runbook 2~3개, Postmortem 2건(vLLM 기동 실패, 재현 장애), #336 마무리, 보안팀에 S10 재검증 요청 | 문서 PR, #336 닫힘 |

### 5주차 (12/21 ~ 12/28, 12/25 휴일)

- 12/21: 이상 탐지(A1)·추세 예측(A2) 규칙, 부하 시험 p95와 SLO 검증, KEDA 확장 분석(S10)
- 12/22: Webhook 자동 대응(A3) + 장애 재현 2(노드 drain 또는 LLM 대체 경로)에서 탐지 → 자동 조치 → 복구까지 한 번에 시연
- 12/23~24: 운영·장애 대응 보고서(O3), README(O1), 보안 개선 1건 추가(P3) 재검증
- 12/26: 시연 리허설, 비용 정리, 발표 전날 예약 삭제 중지
- 시간이 남으면: LLM 알림 요약(A4), Canary, 트레이스, LiveKit·MLOps(결정된 경우)

## 8. 정할 것

- LiveKit: 풀스택 #185가 시작 전이라 12/14 LTE 판단이 가능한지. 불가하면 대비책(저프레임 JPEG)으로 갈지
- #168 앱 `/metrics` 일정: 늦어지면 필수 5지표를 ALB 지표로 제출할지 (추천: 그렇게 하고 앱 지표는 추가로 붙임)
- SLA 범위: 과정 서비스라 실제 고객 계약은 없음. "고객에게 약속한다면" 형식의 문서로 둘지
