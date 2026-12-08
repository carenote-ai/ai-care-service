# Spec: ci (GitHub Actions)

## 목표

GitHub Actions 워크플로로 **매일 원복·삭제**를 자동으로 돌립니다(인프라 1.2, 3.13). 사람이 손으로 하던 `ai-care-up`(`morning.sh`)과 `ai-care-down`(`teardown.sh`)을 정해진 시각에 대신 실행하고, 결과를 Discord 운영 채널로 알립니다.

- 이번 범위(1단계, 12/10 마감): 매일 원복·삭제, 삭제 예고, 수동 버튼, 실패 알림. 이를 위한 GitHub Terraform 역할 권한
- 다음 단계: 빌드·ECR 푸시·태그 갱신(2단계), PR 검사(3단계). 이 문서에 이어서 적습니다
- 근거: `../docs/04-infra/인프라_구성.md` v0.7의 1.2, 3.13, 3.19, `SPEC-gitops.md` "아침·밤 순서"

## 워크플로

`.github/workflows/`에 둡니다. cron은 UTC입니다. GitHub의 예약 실행은 바쁜 시간에 몇 분~수십 분 늦을 수 있습니다.

| 파일 | 트리거 | KST | 하는 일 |
|---|---|---|---|
| `infra-up.yml` | `schedule: '30 23 * * 0-4'`, `workflow_dispatch`(수동 원복) | 평일 08:30 | `morning.sh --yes`. 끝나면 결과와 준비 안 된 앱 목록을 Discord로 |
| `infra-down.yml` | `schedule: '59 14 * * *'`, `workflow_dispatch`(지금 삭제) | 매일 23:59 | 건너뛰기 표시가 없으면 `teardown.sh --yes`. 결과를 Discord로 |
| `infra-notice.yml` | `schedule: '0 13 * * *'`, `'50 14 * * *'` | 22:00, 23:50 | 클러스터가 떠 있을 때만 삭제 권유·최종 예고를 Discord로. 건너뛰기 표시가 있으면 그 사실을 알림 |
| `infra-skip.yml` | `workflow_dispatch`(오늘 삭제 건너뛰기, 사유 입력) | 수시 | 클러스터에 태그 `ai-care/skip-teardown=<KST 날짜>`를 붙이고 Discord에 사유와 실행자를 기록 |

- **건너뛰기 표시는 클러스터 태그**에 둡니다. 클러스터와 함께 사라지므로 다음 날 자동으로 풀리고, 따로 지울 저장소가 없습니다. `infra-down`의 **예약 실행**은 태그 날짜가 오늘(KST)일 때만 건너뜁니다. 수동 실행(지금 삭제)은 태그와 상관없이 지웁니다. 낮에 손으로 `terraform plan`을 하면 이 태그가 차이로 보이는데, 무시해도 됩니다.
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
| EC2 | `Describe*`. NAT·EIP·라우트·보안 그룹(규칙)·launch template 생성·삭제, `RunInstances`(노드 그룹 생성 때 EKS가 호출자 권한을 확인), `CreateTags`·`DeleteTags` | 리전 `ap-northeast-2` 조건 |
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
| 예약 실행 조건·예고 | 수동 실행으로는 확인되지 않음. 예약 실행을 켠 첫날 22:00·23:50 예고와 23:59 삭제 메시지로 확인 |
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
- [ ] 수동 실행으로 삭제·원복 각 1회 성공, Discord 메시지 확인
- [ ] `infra-skip` 실행 후 태그·Discord 메시지 확인
- [ ] 예약 실행 켬, 첫날 22:00·23:50 예고, 23:59 자동 삭제, 다음 날 08:30 자동 원복 확인
- [ ] 심사일(12/11) `infra-skip` 후 23:59 예약 삭제가 건너뛰어지는지 확인

## 열린 질문

1. 22:00·23:50 예고를 주말에도 보낼지. 추천: 클러스터가 떠 있을 때만 보내므로 매일 둡니다.
2. `infra-up` 실패 시 자동 재시도 여부. 추천: 하지 않음. `morning.sh`가 이어서 실행되도록 만들어져 있어 사람이 원인을 보고 다시 누릅니다.
