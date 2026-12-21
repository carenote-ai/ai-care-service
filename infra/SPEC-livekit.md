# Spec: livekit (실시간 영상 서버)

## 목표

풀스택 #185(F-LIVE-03, 코드 병합 완료)가 운영에서 실기기 확인을 할 수 있게 LiveKit 서버를 띄웁니다. 영상을 저장하지 않고, 입장은 API가 발급한 토큰으로만 합니다.

- 근거: `../docs/04-infra/인프라_구성.md` 3.20.3(추천 구성)·3.20.4(토큰·방 수명), #185 12/18 댓글(실기기 확인 목록)
- 이번 범위(1단계): LiveKit 1대, 시그널링 `wss://media.carenote-ai.cloud`(ALB), 미디어 UDP 7882·TCP 7881 직접 접속, api·긴급 워커 연결, webhook 감사 로그
- 범위 밖(2단계): TURN(TLS 443·UDP 3478, 노드 TLS 인증서), Prometheus 지표 패널, 발표장 망 시험. 발표장에서 UDP·7881이 막히면 2단계로 TURN을 켭니다

## 결정 (12/18, 사용자 승인)

| 정한 것 | 결정 | 이유 |
|---|---|---|
| 노드 외부 IP | 고정 IP(EIP) 없이 노드 공인 IP를 LiveKit이 기동 때 알아냄(`rtc.use_external_ip`) | 앱은 시그널링 도메인으로 접속하고 미디어 주소는 서버가 알려 줘 IP가 고정일 필요가 없음. 매일 원복에 단계가 늘지 않고 연결 안 된 EIP 요금도 없음. 3.20.3의 EIP 원안은 TURN 도메인을 IP에 묶어야 할 때(2단계) 다시 봄 |
| TURN | 1단계에서 끔 | 서버에 공인 IP가 있으면 LTE 폰도 UDP 7882·TCP 7881로 바로 붙음. TURN/TLS는 노드에 인증서를 넣는 일이 따로 커서 필요가 확인되면 켬 |
| 배포 방식 | 공식 Helm 차트 대신 매니페스트(Deployment 1개, `hostNetwork`) | 설정이 config 한 장이고 리소스가 적어 차트 값보다 읽기 쉬움 |
| 방 자동 생성 | `room.auto_create: true` | 감지 폰이 방 행보다 먼저 방에 들어갈 수 있음(#185) |
| 켜고 끄기 (12/21) | GPU처럼 평소 꺼 둠. media 노드 그룹 0/0/1, LiveKit `replicas: 0`(ArgoCD가 replicas 차이 무시). 쓸 때 GitHub Actions `infra-media-up`, 다 쓰면 `infra-media-down`(수동 실행). 잊어도 23:59 `infra-down`이 지움 | 실시간 영상은 사건·시연 때만 씀. 꺼져 있어도 api·워커는 스켈레톤 열람으로 돌아가고 긴급 체인은 영향 없음(방 지우기 `DeleteRoom` 실패 로그만, 5초 제한). 노드 수를 사람이 CLI로 바꾸던 일을 워크플로 한 번으로 |
| 키 | Secrets Manager `ai-care/livekit/api`(JSON `{"key": "...", "secret": "..."}`) → ESO → `media`·`app` 네임스페이스 Secret | LiveKit 서버, api(토큰 발급·webhook 확인), 긴급 워커(방 지우기)가 같은 키를 씀 |

## 구성

```
감지 폰·담당자 앱 ──wss──▶ ALB(media.carenote-ai.cloud, 443) ──▶ LiveKit 7880 (시그널링)
감지 폰·담당자 앱 ──UDP 7882 / TCP 7881──▶ media 노드 공인 IP (미디어)
api(토큰 발급), worker-emergency(DeleteRoom) ──▶ ws://livekit.media.svc.cluster.local:7880
LiveKit webhook ──▶ http://api.app.svc.cluster.local/api/v1/webhooks/livekit (서명 확인)
```

| 위치 | 바꾸는 것 |
|---|---|
| ai-care-service `infra/terraform/ephemeral/nodes.tf` | media 노드 그룹 0/0/1(12/18 1/1/1 → 12/21 평소 꺼짐) |
| ai-care-service `.github/workflows/infra-media-up.yml`·`infra-media-down.yml` | 노드 그룹 1대·0대, `livekit` 1대·0대, 켜기 뒤 `https://media.carenote-ai.cloud/` 200 확인, Discord 알림 |
| ai-care-deploy `manifests/livekit/base` | ConfigMap(설정), ExternalSecret(키), Deployment(`hostNetwork`, media 노드 고정), Service, Ingress(`media.carenote-ai.cloud`, ALB 그룹 `ai-care`) |
| ai-care-deploy `apps/services/livekit.yaml` | ArgoCD 앱. `ignoreDifferences` `/spec/replicas` + `RespectIgnoreDifferences`(vllm과 같음) |
| ai-care-deploy `manifests/api`, `manifests/worker-emergency` | `LIVEKIT_URL`·`LIVEKIT_PUBLIC_URL`·`LIVEKIT_API_KEY`·`LIVEKIT_API_SECRET` |

- 보안 그룹 `ai-care-media`(이미 있음)는 7880을 인터넷에 열지 않습니다. ALB → 7880은 ALB 컨트롤러가 노드 보안 그룹에 규칙을 더합니다(다른 앱 Pod와 같은 방식).
- webhook은 LiveKit Pod가 `hostNetwork`라 출발지가 media 노드 IP(public 서브넷)입니다. api NetworkPolicy가 이미 public 서브넷 대역(ALB용)을 허용해 그대로 통과합니다.

## 할 일과 확인

1. [x] Secrets Manager `ai-care/livekit/api`에 값 넣기(사용자, AI가 안내)
2. [x] ai-care-service PR: 이 스펙, media 노드 1대 → 병합 뒤 오늘 클러스터는 `aws eks update-nodegroup-config`로 1대(사용자)
3. [x] ai-care-deploy PR: LiveKit·Ingress·api·워커 환경변수 → 병합 뒤 ArgoCD 동기화
4. [x] 확인: `wss://media.carenote-ai.cloud` 접속, LiveKit 로그에 외부 IP, api 로그에 "LiveKit 설정이 없어" 경고가 사라짐
5. [x] 풀스택에 #185 실기기 확인 요청(송출 토큰으로 시청 거부, `auto_create`는 이 설정으로 확인)

1~5는 12/21 완료(deploy #75·#78, #1020 댓글). 그 뒤 평소 꺼 두기로 바꿈:

6. [x] ai-care-service PR #1059: `nodes.tf` 0/0/1, `infra-media-up`·`infra-media-down`
7. [x] ai-care-deploy PR #79: LiveKit `replicas: 0`, ArgoCD replicas 차이 무시
8. [x] 확인: `infra-media-down` 성공(run 50723183985, 노드 0대), `infra-media-up` 성공(run 50723485679, 노드 Ready, LiveKit Ready, 200) — 12/21
9. [ ] 확인: 다음 원복(12/22 08:30 `infra-up`)에서 media 노드 0대·LiveKit 0대. 확인 방법: `kubectl get nodes -l workload=media`(없음), `kubectl -n media get deploy livekit`(0/0)

## 되돌리기

ai-care-deploy PR revert(앱이 다시 "LiveKit 설정 없음"으로 스켈레톤만 엶) → `nodes.tf`를 0대로 되돌림.

평소 꺼 두기(12/21)만 되돌릴 때: 두 PR revert(`nodes.tf` 1/1/1, LiveKit `replicas: 1`). 그날 클러스터는 `infra-media-up` 한 번.

## 남는 위험

- 0.0.0.0/0으로 열린 미디어 포트 2개(7881/TCP, 7882/UDP). 보안 그룹 주석대로 보안팀 검토 대상입니다.
- 노드가 바뀌면 진행 중인 영상이 끊깁니다(단일 노드). 시연 중 노드 교체는 없습니다.
