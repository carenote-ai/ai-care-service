# 철거 전 기록 사본

RDS, Prometheus, AWS 계정에만 있던 기록을 2026-12-29 09시(KST)에 꺼낸 사본입니다. 저장소가 공개라 사용자명, 로컬 경로, 계정 ID, 노드 IP는 뺐습니다.

| 파일 | 내용 |
|---|---|
| `mlflow.json` | 실험 6개, 실행 18건의 파라미터·지표·태그, 모델 `fall-filter` v1과 별칭 `champion` |
| `app-settings.json` | 관리자가 고른 LLM 모델(없음, 처음 값 사용)과 낙상 민감도(`high`), 운영에 쓰인 감지 설정 14개 버전 |
| `aws-budgets.json` | 콘솔에서 만든 예산 3개와 알림 기준. 받는 사람 메일은 없음 |
| `metrics/*.csv.gz` | 운영 대시보드 `ai-care-ops`의 Prometheus 패널 값, API Pod 수, 울린 알림. 열은 `time_kst, panel, labels, value` |

지표는 `all-30m`이 12/8부터 30분 간격이고, 나머지는 시험한 날의 1분 간격입니다. 노드는 파일마다 `node1`, `node2`처럼 새로 번호를 붙여, 다른 파일의 같은 번호와는 관계가 없습니다. ALB·SQS·RDS·Redis 지표(CloudWatch)는 들어 있지 않습니다.

## 없는 것

- Grafana에만 있는 것으로 보이는 대시보드 1개(운영 29개, 저장소와 차트 정의 28개). 로그인이 필요해 꺼내지 못했습니다.
- 합성 낙상 실험 스크립트 `sim_experiment.py`, `score_sim.py`, `upload_sim.py`. `models` 버킷은 VPC 밖에서 객체를 읽을 수 없습니다.
- 클립별 평가 점수. AI Hub 라이선스를 확인하기 전이라 뺐습니다.
- 모델 파일과 학습 데이터. 저장소에 두지 않습니다.
