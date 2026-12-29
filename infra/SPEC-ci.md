# Spec: ci (GitHub Actions)

## 목표

GitHub Actions 워크플로로 **매일 원복·삭제**를 자동으로 돌립니다(인프라 1.2, 3.13). 사람이 손으로 하던 `ai-care-up`(`morning.sh`)과 `ai-care-down`(`teardown.sh`)을 정해진 시각에 대신 실행하고, 결과를 Discord 운영 채널로 알립니다.

- 이번 범위(1단계, 12/10 마감): 매일 원복·삭제, 삭제 예고, 수동 버튼, 실패 알림. 이를 위한 GitHub Terraform 역할 권한
- 다음 단계: 빌드·ECR 푸시·태그 갱신(2단계), PR 검사(3단계). 이 문서에 이어서 적습니다
- 근거: `../docs/04-infra/인프라_구성.md` v0.7의 1.2, 3.13, 3.19, `SPEC-gitops.md` "아침·밤 순서"

## 워크플로

`.github/workflows/`에 둡니다. 예약 시각은 GitHub `schedule`이 아니라 EventBridge Scheduler(Asia/Seoul)가 정하고, Lambda `ai-care-infra-dispatch`가 `workflow_dispatch`로 워크플로를 실행합니다(`infra/terraform/persistent/scheduler.tf`, 12/10). GitHub `schedule`은 12/9 실측에서 8~15시간 늦거나 빠졌습니다.

| 파일 | 트리거 | KST | 하는 일 |
|---|---|---|---|
| `infra-up.yml` | 예약 `up-0830-weekd`(`trigger=scheduler`), `workflow_dispatch`(수동 원복) | 평일 08:30 | `morning.sh --yes`. 끝나면 결과와 준비 안 된 앱 목록을 Discord로 |
| `infra-down.yml` | 예약 `down-2359`(`trigger=scheduler`), `workflow_dispatch`(지금 삭제) | 매일 23:59 | 건너뛰기 표시가 없으면 `teardown.sh --yes`. 결과를 Discord로 |
| `infra-notice.yml` | 예약 `notice-1730`·`1800`·`2000`·`2200`·`2330`(`kind` 입력) | 17:30, 18:00·20:00·22:00, 23:30 | 클러스터가 떠 있을 때만 Discord로 보냄. 17:30 수동 삭제 권유와 18·20·22시 상기는 `infra-down` 실행 링크, 23:30 최종 예고는 `infra-skip` 실행 링크(오늘만 중지)를 붙임(12/9). 23:30은 예약 실행 지연을 감안해 23:59보다 넉넉히 앞에 둠. 예약 `infra-down`은 클러스터가 이미 없으면 아무것도 하지 않음(12/9). 건너뛰기 표시가 있으면 그 사실을 알림 |
| `infra-skip.yml` | `workflow_dispatch`(오늘 삭제 건너뛰기, 사유 입력) | 수시 | 클러스터에 태그 `ai-care/skip-teardown=<만료 시각>`(다음 06:00 KST, 예: `2026-12-10T06:00+09:00`)을 붙이고 Discord에 사유와 실행자를 기록 |

- **건너뛰기 표시는 클러스터 태그**에 둡니다. 클러스터와 함께 사라지므로 다음 날 자동으로 풀리고, 따로 지울 저장소가 없습니다. `infra-down`의 **예약 실행**은 지금이 태그의 만료 시각 전일 때만 건너뜁니다. 날짜로 비교하면 23:59 예약이 자정을 넘겨 지연될 때 건너뛰기가 무시되므로 만료 시각으로 비교합니다(12/9). 수동 실행(지금 삭제)은 태그와 상관없이 지웁니다. 낮에 손으로 `terraform plan`을 하면 이 태그가 차이로 보이는데, 무시해도 됩니다.
- **예약 실행 스위치**: `infra-up`·`infra-down`·`infra-notice`의 예약 실행은 Actions Variable `INFRA_SCHEDULE_ENABLED=true`일 때만 돕니다(수동 실행은 항상). 첫 수동 시험이 성공한 뒤 켜고, 여러 날 끌 때도 이 값을 바꿉니다.
- **심사일(12/11, 12/28)**: 당일 `infra-skip`을 누릅니다.
- 주말 원복은 `infra-up`을 손으로 실행합니다. 삭제는 주말에도 돕니다(켜 둔 것을 잊는 경우 대비).
- `infra-up`·`infra-down`·`infra-skip`은 같은 `concurrency` 그룹(`infra-lifecycle`, 취소 안 함)이라 겹쳐 돌지 않습니다.
- 시간 제한: `infra-up` 60분, `infra-down` 60분.
- 실패하면(어느 단계든) Discord 운영 채널로 즉시 알리고 실행 로그 링크를 붙입니다(1.2 "금요일 밤 삭제 결과"). 알림에는 개인정보를 넣지 않습니다.

## 공통 준비 단계

1. `actions/checkout`
2. `aws-actions/configure-aws-credentials`로 OIDC → `ai-care-github-terraform` 역할(세션 1시간). 역할 ARN은 Actions Variables `TERRAFORM_ROLE_ARN`
3. `hashicorp/setup-terraform`(로컬과 같은 `1.17.2`), `kubectl`(클러스터와 같은 `1.36`), `jq`·`aws` CLI(러너 기본)
4. Discord 웹훅 주소는 **Secrets Manager `ai-care/discord/ops-webhook-url`**에서 읽습니다. GitHub Secrets에 따로 두지 않아 값이 한 곳에만 있습니다. 로그에 찍히지 않게 `::add-mask::` 합니다

액션은 커밋 SHA로 고정합니다(공급망 보호).

## GitHub Terraform 역할 권한 (persistent `iam.tf`, 보안팀 검토)

12/7 밤 삭제와 12/8 아침 원복 때 stu01이 실제로 부른 API(CloudTrail)에서 뽑았습니다. 지금 역할에는 state 접근과 RDS 시작·정지만 있습니다.

| 묶음 | 권한 | 범위 |
|---|---|---|
| EKS | 클러스터·노드 그룹·애드온·Access Entry·Pod Identity 연결의 생성·조회·삭제, 태그 | 클러스터 `ai-care`와 그 하위 리소스 ARN만. `DescribeAddonVersions`·`ListClusters`는 `*` |
| EC2 | `Describe*`. NAT·EIP·라우트·보안 그룹(규칙)·launch template 생성·삭제, `RunInstances`(노드 그룹 생성 때 EKS가 호출자 권한을 확인), `CreateTags`·`DeleteTags`. `DeleteNetworkInterface`(`teardown.sh`가 CNI가 남긴 ENI를 지움) | 리전 `ap-northeast-2` 조건. ENI 삭제는 `cluster.k8s.amazonaws.com/name=ai-care` 태그가 붙은 것만 |
| IAM 역할 | 역할 생성·삭제·조회·태그, 정책 붙이기·떼기 | 이름이 `ai-care-cluster-*`, `app-eks-node-group-*`, `gpu-eks-node-group-*`, `media-eks-node-group-*`인 역할만. 붙일 수 있는 정책은 AWS 관리형 4개(`AmazonEKSClusterPolicy`, `AmazonEKSWorkerNodePolicy`, `AmazonEKS_CNI_Policy`, `AmazonEC2ContainerRegistryReadOnly`)만(`iam:PolicyARN` 조건) |
| IAM PassRole | 위 역할을 `eks.amazonaws.com`·`ec2.amazonaws.com`에, Pod Identity 역할(persistent `aws_iam_role.pod`·`ebs_csi`)을 `pods.eks.amazonaws.com`에만 | `iam:PassedToService` 조건 |
| ELB | `DescribeLoadBalancers`·`DescribeTargetGroups`·`DescribeTags` (`teardown.sh` 대기 단계) | `*` (조회만) |
| Secrets Manager | `GetSecretValue` | `ai-care/argocd/repo-key`(`argocd-repo-secret.sh`), `ai-care/discord/ops-webhook-url`만. 복호화는 서비스 키, `kms:ViaService=secretsmanager` 조건 |
| SSM | `GetParameter` | `/aws/service/eks/*`(노드 AMI 조회) |

- **권한 상승 방지**: 새 역할은 정해진 이름으로만 만들고 붙일 정책도 4개로 묶여 있어, 이 역할이 관리자 권한을 가진 역할을 만들거나 영구 묶음의 역할을 고칠 수 없습니다.
- **남는 위험**: `RunInstances`·NAT 생성 권한이 있어 워크플로를 악용하면 이 리전에 비용이 생길 수 있습니다. 역할은 `main` 브랜치 실행만 빌릴 수 있고(`sub` 조건), `main`은 PR 필수입니다.
- 이 역할은 이미 EKS 클러스터 관리자입니다(`tf-ephemeral` `access.tf`). `kubectl` 단계는 추가 권한이 필요 없습니다.
- 첫 실행에서 `AccessDenied`가 나면 CloudTrail의 거부 이벤트로 빠진 권한을 확인해 더합니다. 넓은 와일드카드로 메우지 않습니다.

## 명령

```bash
# 권한 정책 시험(AWS 호출 없음)
terraform -chdir=infra/terraform/persistent test
# 수동 실행(첫 시험)
gh workflow run infra-up.yml
gh run watch
```

## 파일 구조

```
.github/workflows/
  infra-up.yml
  infra-down.yml
  infra-notice.yml
  infra-skip.yml
infra/scripts/
  morning.sh, teardown.sh        # 있음. 워크플로가 그대로 부름
  discord-notify.sh              # 신규. 웹훅 주소를 Secrets Manager에서 읽어 메시지 1개 전송
infra/terraform/persistent/
  iam.tf                         # github_terraform 정책 확장
  tests/iam.tftest.hcl           # 조건(이름·정책 ARN·PassedToService) 시험 추가
```

## 시험

| 대상 | 방법 |
|---|---|
| 워크플로 문법 | GitHub 등록 상태(잘못된 YAML은 invalid로 표시)와 수동 실행. `actionlint`는 쓰지 않음(12/8 결정, 워크플로가 늘어나는 2단계에서 다시 판단) |
| 권한 정책 | `terraform test`: IAM 역할 리소스 범위, `iam:PolicyARN`·`iam:PassedToService` 조건, 와일드카드 액션 없음 |
| `discord-notify.sh` | 로컬에서 운영 채널로 시험 메시지 1개 |
| 원복·삭제 | 사용자가 보는 자리에서 `workflow_dispatch`로 `infra-down` → `infra-up` 순서로 1회씩. 성공한 뒤에 `schedule`을 켭니다 |
| 예약 실행 조건·예고 | 수동 실행으로는 확인되지 않음. 예약 실행을 켠 첫날 17:30·18·20·22시·23:30 알림과 23:59 삭제 메시지로 확인 |
| 건너뛰기 | `infra-skip` 실행 → 클러스터 태그와 Discord 메시지 확인. 실제로 건너뛰는지는 예약 실행을 켠 뒤 첫 심사일(12/11) 23:59에 확인(수동 `infra-down`은 태그를 무시하고 지우므로 시험에 쓰지 않음) |

## 경계

- 항상: 액션 SHA 고정, 비밀값 마스킹, 실패 알림, 같은 그룹으로 겹침 방지
- 먼저 묻기: 역할 권한 추가(이번 PR), persistent apply(사용자가 실행), 예약 실행 켜기
- 하지 않음: 장기 액세스 키, GitHub Secrets에 웹훅 복사, `*` 액션 권한, 고객·팀원에게 Discord 전송(운영 채널만)

## 완료 조건

- [x] 이 스펙 승인
- [x] `iam.tf` 권한 확장 + `terraform test` 통과, 사용자 persistent apply (PR #312, 12/8)
- [ ] 보안팀 검토
- [x] 워크플로 4개 + `discord-notify.sh` (PR #317). `discord-notify.sh` 운영 채널 시험 메시지 확인(12/8)
- [x] 수동 실행으로 삭제·원복 각 1회 성공, Discord 메시지 확인 (`infra-down` 12/8 18:38 run 48031523260, `infra-up` 12/9 09:53 run 48200038516. Discord 전송은 `curl -f`라 실패하면 run이 실패함)
- [ ] `infra-skip` 실행 후 태그·Discord 메시지 확인
- [x] 예약 실행 켬, 첫날 17:30·18·20·22시·23:30 알림, 23:59 자동 삭제, 다음 날 08:30 자동 원복 확인 (EventBridge 전환 뒤 첫날 12/10: `infra-notice` 17:30·18:00·20:00·22:00·23:30, `infra-down` 23:59 run 48574518770, `infra-up` 12/11 08:30 run 48672960252 모두 성공)
- [x] ~~심사일(12/11) `infra-skip` 후 23:59 예약 삭제가 건너뛰어지는지 확인~~ 해당 없음: 심사가 12/11 오전에 끝나 밤 삭제를 건너뛸 필요가 없었음. 건너뛰기 동작 자체는 아직 시험하지 않음(위 `infra-skip` 항목)

## 열린 질문

1. 17:30~23:30 알림을 주말에도 보낼지. 추천: 클러스터가 떠 있을 때만 보내므로 매일 둡니다.
2. `infra-up` 실패 시 자동 재시도 여부. 추천: 하지 않음. `morning.sh`가 이어서 실행되도록 만들어져 있어 사람이 원인을 보고 다시 누릅니다.

---

# 2단계: 빌드·ECR 푸시·태그 갱신 (초안, 12/8)

## 목표

`main`에 병합된 서비스 코드를 이미지로 빌드해 ECR에 올리고, `ai-care-deploy`의 이미지 태그를 바꿔 ArgoCD가 배포하게 합니다(인프라 3.12, 3.13 배포 흐름 3~5). 사람이 이미지를 손으로 만들거나 태그를 고치는 일을 없앱니다.

## 지금 상태 (12/8 확인)

| 항목 | 상태 |
|---|---|
| ECR 저장소 `ai-care/{fe,api,worker,dlq-handler,vllm}` | 있음. 태그 불변, 푸시 시 스캔, 최근 20개 유지 |
| ECR 푸시 역할 `ai-care-github-ecr-push` | 있음(main 브랜치 OIDC, 우리 저장소에만 푸시). Actions Variable `ECR_PUSH_ROLE_ARN`은 아직 없음 |
| Dockerfile | `backend/api`, `backend/worker`, `backend/dlq-handler`, `apps/Dockerfile`(FE, #226을 12/8 인프라가 가져옴, PR #335). 빌드 컨텍스트는 모두 저장소 루트 |
| 쓰기용 GitHub App | `DEPLOY_APP_ID`, `DEPLOY_APP_PRIVATE_KEY` 등록됨(12/4) |
| `ai-care-deploy`의 앱 매니페스트 | **없음**. `manifests/hello`만 있음. 태그를 바꿀 대상이 아직 없음 |

## 범위

- **2-1 빌드·푸시**: `fe`, `api`, `worker`, `dlq-handler` 4개. `vllm`은 외부 이미지 복사본이라 제외(필요할 때 손으로 복사)
- **2-2 태그 갱신**: `ai-care-deploy`에 서비스 매니페스트(`manifests/<서비스>/base`, Kustomize `images:`)가 생긴 뒤에 붙입니다. 매니페스트 작성은 이 스펙 밖(gitops)입니다

## 워크플로 `build.yml` (2-1)

| 항목 | 내용 |
|---|---|
| 트리거 | `push` to `main`, `workflow_dispatch`(서비스를 골라 또는 전부) |
| 대상 결정 | **바뀐 서비스만 빌드**합니다(12/4 답변 1번 약속, 무료 플랜 월 2,000분). 첫 job이 `git diff <before>..<sha>`로 서비스를 고르고 matrix로 넘깁니다(새 액션 없이). 서비스별 경로: `fe` = `apps/care-app/**`·`apps/admin-web/**`·`apps/nginx/**`·`apps/Dockerfile`·`packages/ui/**`·`packages/contracts/**`, 백엔드 3개 = `backend/<서비스>/**`·`packages/shared/**`·`packages/contracts/**`·`config/**`. `pnpm-lock.yaml`·루트 `package.json`·`build.yml`이 바뀌면 전부 |
| 태그 | 커밋 SHA 앞 12자리(`${GITHUB_SHA::12}`). 같은 태그가 이미 있으면(재실행) 푸시를 건너뜀. 태그 불변이라 덮어쓰기는 ECR이 거부 |
| 빌드 | `docker/build-push-action`, 캐시는 GitHub Actions 캐시(`type=gha`). 플랫폼 `linux/amd64`만(노드가 x86) |
| 인증 | OIDC → `ECR_PUSH_ROLE_ARN`(main만). 다른 권한 없음 |
| 결과 | 실패 시 Discord 운영 채널 알림(1단계 `discord-notify.sh` 재사용). 이 역할에는 Secrets Manager 권한이 없어 **권한 1줄 추가 필요**(아래) |
| 동시 실행 | `concurrency: build-${{ github.ref }}`, 취소 안 함 |

## 태그 갱신 (2-2, 매니페스트가 생긴 뒤)

같은 워크플로 마지막 job에서:
1. `actions/create-github-app-token`으로 `ai-care-deploy` 전용 1시간 토큰 발급
2. `ai-care-deploy` 체크아웃 → 빌드한 서비스마다 `infra/scripts/set-image-tag.sh`가 `manifests/*/base/kustomization.yaml`의 `images` 중 그 서비스 항목의 `newTag`만 바꿈. 항목이 없는 서비스(아직 배포 전)는 건너뜀. `worker` 이미지는 그 이미지를 쓰는 앱(`worker-emergency`, 나중에 `worker-regular`) 모두에 반영
   - 빌드가 하나라도 실패하면 태그를 바꾸지 않음(12/9). 실패 알림은 빌드 job이 보냄
3. 커밋 메시지에 원본 커밋 SHA·PR 링크 → `main`에 바로 push. 앞질러진 경우(non-fast-forward) `pull --rebase` 후 3회까지 재시도
- `ai-care-deploy`는 12/24에 public으로 바꾸고 main 보호 규칙(PR 필수, 강제 push·삭제 금지)을 켰습니다. 태그를 올리는 App `carenote-ai-deploy-writer`는 규칙의 예외(bypass)로 등록해 `main`에 바로 push합니다
- 롤백은 이 커밋을 revert(3.13)

## 권한 변경 (persistent, 보안팀 검토)

| 역할 | 추가 | 이유 |
|---|---|---|
| `ai-care-github-ecr-push` | `secretsmanager:GetSecretValue` on `ai-care/discord/ops-webhook-url` + `kms:Decrypt`(`kms:ViaService` 조건) | 실패 알림 |
| `ai-care-github-ecr-push` | `ecr:DescribeImages` on 우리 저장소 | 같은 태그가 있는지 확인 |

## 시험

| 대상 | 방법 |
|---|---|
| 권한 | `terraform test`(ECR 푸시 역할에 `*` 액션 없음, Secrets 범위 1개) |
| 빌드·푸시 | `workflow_dispatch` 1회 → ECR 4개 저장소에 같은 SHA 태그, 스캔 결과 확인 |
| 재실행 | 같은 커밋으로 다시 실행 → 푸시 건너뜀, 성공 |
| 태그 갱신(2-2) | `hello`로 먼저 시험: 태그 바뀐 커밋이 `ai-care-deploy`에 생기고 ArgoCD가 새 이미지로 바꾸는지 |

## 경계

- 항상: 액션 SHA 고정, main 브랜치 OIDC, 태그 불변 유지
- 먼저 묻기: 역할 권한 추가(persistent apply는 사용자), `ECR_PUSH_ROLE_ARN` 등록(사용자), `ai-care-deploy`에 자동 push 시작
- 하지 않음: `latest` 같은 바뀌는 태그, PAT·장기 키, 워크플로가 클러스터에 직접 배포, FE Dockerfile 작성(#226 풀스택)

## 완료 조건

- [ ] 이 초안 승인
- [x] ECR 푸시 역할 권한 추가 + `terraform test`, 사용자 persistent apply, `ECR_PUSH_ROLE_ARN` 등록 (역할 `github_ecr_push`, Actions Variable `ECR_PUSH_ROLE_ARN` 있음, 12/11 확인)
- [x] `build.yml` 수동 실행으로 4개 이미지 푸시 확인, 한 서비스만 바꾼 병합에서 그 서비스만 빌드되는지 확인 (수동 실행 대신 병합으로 확인: PR #487 병합 run 48723484259에서 4개 모두 빌드, PR #484 병합 run 48504988102에서 `fe`만 빌드, 서비스 변경 없는 PR #467은 빌드 건너뜀)
- [x] (2-2) 태그 갱신 job 추가(`build.yml`의 `deploy`, 12/9). 서비스별 ArgoCD 앱으로 나눈 뒤라 `hello` 대신 실제 서비스로 시험

## 열린 질문

1. 서비스 매니페스트(`fe`·`api`·`worker`·`dlq-handler`)를 `ai-care-deploy`에 누가 언제 쓰는지. 추천: 인프라가 이번 주에 `gitops` 작업으로 씀(환경변수·시크릿 목록은 풀스택 확인)
2. (결정, 12/22) `build.yml`에도 Trivy 이미지 검사를 넣습니다. 베이스 이미지(`FROM`)가 바뀐 서비스만 ECR에 올리기 전에 검사하고, 높음·치명이 있으면 푸시와 배포를 멈춥니다. PR 검사의 Trivy는 설정만 보고, ECR 스캔은 배포를 막지 않기 때문입니다(#1082)
