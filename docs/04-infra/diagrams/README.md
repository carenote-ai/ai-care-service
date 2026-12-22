# 인프라 설계도

draw.io(diagrams.net) 형식입니다. VS Code 확장 `hediet.vscode-drawio`나 draw.io 데스크톱 앱으로 열어 위치·스타일을 직접 고칠 수 있습니다.
AI가 다시 생성하거나 고칠 수 있도록 압축하지 않은 XML(`.drawio`)로 저장합니다. 발표 자료에는 draw.io에서 PNG·SVG로 내보내 씁니다.

## 도식 목록 (넓은 범위 → 좁은 범위)

| 파일 | 범위 | 용도 |
|---|---|---|
| `00_시스템_개요.drawio` | 사용자·기기·외부 서비스와 우리 시스템 | 발표 첫 장 |
| `01_AWS_인프라.drawio` | 리전·VPC·AZ·서브넷·노드 그룹·AWS 관리형 서비스 | 전체 구조 파악 |
| `02_app_노드_업무.drawio` | app 노드 그룹의 `app`·`llm`(LiteLLM) 네임스페이스 | 서비스 워크로드 |
| `03_app_노드_운영.drawio` | app 노드 그룹의 `platform`·`monitoring`·`argocd`·`ml`(mlflow, 섀도 판정·평가·재학습 CronJob) | 운영 도구 |
| `04_gpu_media_노드.drawio` | `gpu`(vLLM), `media`(LiveKit) 노드 그룹. 둘 다 평소 0대 | 특수 노드 |
| `10_흐름_낙상_알림체인.drawio` | 낙상 감지 → 알림 체인 → 조치·119 | 핵심 시나리오 |
| `11_흐름_GitOps_배포.drawio` | 코드 push → ECR → ArgoCD, 매일 삭제·원복 | 배포·운영 |

노드 그룹마다 taint로 올라가는 워크로드가 정해져 있어(`docs/decisions/004`) 상세도는 노드 그룹 → 네임스페이스 단위로 나눴습니다.
가장 작은 단위는 Pod가 아니라 Deployment·StatefulSet·CronJob이고, 개수는 `×2`, `1~3`(KEDA)처럼 표시합니다.

## 그리기 규칙

| 항목 | 규칙 |
|---|---|
| 페이지 | 1600×900(16:9), 파일당 한 페이지 |
| 아이콘 | AWS는 `mxgraph.aws4.*`, 쿠버네티스는 `mxgraph.kubernetes.icon` |
| 영구 / 일회용 | 영구 묶음은 실선, 매일 삭제·원복하는 일회용 묶음은 점선 테두리 + "(일회용)" |
| 예정·미정 | 아직 배포되지 않은 구성은 회색 점선 + "(예정)"(만들기로 함) 또는 "(미정)"(도입 여부 미결정). 지금은 해당 없음 |
| 선 | 긴급 경로는 빨강 굵은 선, 비동기(큐)는 점선, 그 외 회색 실선 |
| 네임스페이스 색 | app `#E3F2FD`, llm `#F3E5F5`, media `#FFF3E0`, monitoring `#E8F5E9`, platform `#ECEFF1`, argocd `#FCE4EC`, ml `#FFFDE7` |
| 셀 id | `alb`, `ns-app`, `deploy-api`처럼 뜻이 보이는 id (AI가 고칠 때 찾기 쉽게) |

## 근거

`infra/terraform/`(persistent·ephemeral), `carenote-ai/ai-care-deploy`, `docs/04-infra/인프라_구성.md`, `docs/decisions/004`·`005`, 인수인계 이슈 #370.
마지막 현행화: 2026-12-22 (app 노드 ×4를 두 AZ에 2대씩, AZ마다 NAT Gateway, 서비스 5개 AZ 분산, LiveKit 배포·평소 꺼 둠, ML CronJob 3개 반영).
구성이 바뀌면 근거 문서를 먼저 고치고 도식을 맞춥니다.
