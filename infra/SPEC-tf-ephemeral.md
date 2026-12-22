# Spec: tf-ephemeral (일회용 묶음 Terraform)

## 목표

매일 만들고 지우는 **클러스터 묶음**을 Terraform 코드로 정의합니다(인프라 1.2, 3.1). 영구 묶음(`tf-persistent`, 12/3 apply 완료)의 출력값을 읽어 그 VPC 위에 EKS 클러스터를 올립니다.

- 이번 범위: **코드 작성, AWS 없이 할 수 있는 검증, 사용자가 직접 실행하는 첫 생성·삭제 시험 1회.**
  - `terraform apply`·`destroy`는 사용자 승인 후 사용자가 실행합니다.
  - 아침 자동 원복과 밤 자동 삭제 워크플로는 `ci` 모듈에서 만듭니다.
  - ArgoCD 설치와 루트 앱은 `gitops` 모듈에서 만듭니다(열린 질문 2).
- 근거: `../docs/04-infra/인프라_구성.md` v0.7의 1.2, 3.2, 3.3, 3.4, 3.13, 3.16, 3.17, 3.18, 3.19, 6장

## 리소스

| 파일 | 리소스 | 핵심 설정 (근거 절) |
|---|---|---|
| `versions.tf` | terraform·provider 고정, S3 backend | 키 `ephemeral/terraform.tfstate`, `use_lockfile`. 공통 태그 `project=ai-care`, `bundle=ephemeral`, `budget=infra` |
| `persistent.tf` | `terraform_remote_state` (영구 묶음 출력값) | 버킷 이름은 `data.aws_caller_identity`로 만듭니다(계정 ID 하드코딩 금지) |
| `network.tf` | AZ마다 NAT Gateway 1개 + 전용 EIP, private 라우트 테이블의 `0.0.0.0/0` 경로는 같은 AZ의 NAT로(12/22) | 각 AZ의 public 서브넷에 둡니다. 매일 함께 지워져 쓰는 동안만 과금(3.3) |
| `eks.tf` | EKS 클러스터 (`terraform-aws-modules/eks` `21.30.2`) | K8s 1.36. API 엔드포인트 public(열린 질문 4), 컨트롤 플레인 로그 끔(6.3 비용) |
| `eks.tf` | 애드온 | `vpc-cni`, `kube-proxy`, `coredns`, `eks-pod-identity-agent`, `aws-ebs-csi-driver`(영구 묶음 `ebs-csi-controller` 역할) |
| `nodes.tf` | Managed Node Group 3개, media 노드 보안 그룹 | 아래 "노드 그룹" 표. **IMDSv2 필수, hop limit 1을 launch template에 명시**(3.17) |
| `pod_identity.tf` | Pod Identity 연결 | 아래 "Pod Identity 연결" 표. 역할은 영구 묶음에 있고 여기서는 연결만 만듭니다(3.17) |
| `access.tf` | EKS Access Entry | 인프라 IAM 사용자(`stu01`)와 GitHub Terraform 역할만 클러스터 관리자. 팀원 권한은 별도 승인(3.19) |
| `outputs.tf` | 클러스터 이름·엔드포인트, `update-kubeconfig` 명령, 노드 보안 그룹 ID | `gitops`·`ci` 모듈이 읽을 값 |

### 노드 그룹 (3개)

| 그룹 | 사양 | 대수 (최소/평소/최대) | 위치 | 설정 |
|---|---|---|---|---|
| `app` | t3.large, x86, 온디맨드, AL2023 | 4 / 4 / 4 (12/22) | **두 AZ의 private 서브넷에 2대씩** (3.2) | 대수 고정(3.18) |
| `gpu` | g5.xlarge, 온디맨드, EKS AL2023 NVIDIA AMI | 0 / 0 / 1 | 두 AZ의 private 서브넷 중 뜨는 쪽 | taint `nvidia.com/gpu=true:NoSchedule`, 레이블 `workload=gpu`. 0↔1 조절은 `ci` 모듈 워크플로(3.6) |
| `media` | t3.medium, x86, 온디맨드, AL2023 | 0 / 0 / 1 | **두 AZ의 public 서브넷 중 뜨는 쪽** (3.20.3) | taint `dedicated=media:NoSchedule`, 레이블 `workload=media`. launch template에서 공인 IP 자동 할당(아래 "media 노드") |

### media 노드 (LiveKit 영상 중계, 3.20)

LiveKit은 `hostNetwork`로 노드 포트를 그대로 씁니다. 영상은 UDP라 ALB를 지나지 못해 이 노드만 public 서브넷에 둡니다.

| 항목 | 설정 | 이유 |
|---|---|---|
| 대수 | 평소 0대. 영상 시험·시연 때만 1대 | 꺼져 있으면 노드 비용 없음 |
| 공인 IP | launch template에서 공인 IP를 자동 할당 | public 서브넷은 공인 IP가 없으면 클러스터 합류·이미지 받기를 못 합니다(NAT는 private 서브넷용) |
| 고정 IP | 3주차 말 LiveKit 도입 때 영구 묶음에 만들 EIP(12/7 삭제, 연결 안 된 EIP 요금)를 **노드를 1대로 올리는 워크플로가 연결**합니다(`ci` 모듈) | 노드 역할에 EIP 연결 권한을 주지 않습니다. hostNetwork Pod는 IMDS hop limit으로 막히지 않아 노드 역할 권한이 곧 Pod 권한이 됩니다(3.17) |
| 보안 그룹 (인바운드) | 7881/TCP, 7882/UDP, 443/TCP(TURN/TLS), 3478/UDP(TURN/UDP), 출발지 `0.0.0.0/0` | LTE·집 와이파이의 폰이 직접 접속해야 합니다. 시그널링(7880)은 열지 않고 ALB로만 받습니다. 포트 번호는 PoC에서 확인(3.20.3) |
| 노드 역할 | EKS 노드 기본 정책만 (추가 권한 없음) | 위 hostNetwork 이유 |
| LiveKit 설치 | 이 모듈 범위 밖. `gitops` 모듈에서 Helm으로 | Egress 미설치로 녹화 불가를 구성으로 보장(3.20.3) |

### Pod Identity 연결

| 네임스페이스 / ServiceAccount | 영구 묶음 역할 (`pod_role_arns` 키) |
|---|---|
| `app` / `api` | `api` |
| `app` / `worker-emergency` | `worker-emergency` |
| `app` / `worker-regular` | `worker-regular` |
| `app` / `dlq-handler` | `dlq-handler` |
| `app` / `report-cronjob` | `report-cronjob` |
| `llm` / `litellm` | `litellm` |
| `llm` / `vllm` | `vllm` |
| `platform` / `keda-operator` | `keda-operator` |
| `platform` / `external-secrets` | `external-secrets` |
| `platform` / `external-dns` | `external-dns` |
| `platform` / `aws-load-balancer-controller` | `lb-controller` |
| `monitoring` / `loki` | `observability-obs` |
| `monitoring` / `tempo` | `observability-obs` |
| `monitoring` / `grafana` | `grafana` |
| `kube-system` / `ebs-csi-controller-sa` | `ebs-csi-controller` (애드온 설정으로 연결) |

- ServiceAccount 이름은 `gitops` 모듈의 차트 값과 매니페스트가 이 표를 따릅니다. 바꾸면 양쪽을 같이 바꿉니다.
- 네임스페이스는 Terraform이 만들지 않습니다. 연결은 네임스페이스가 없어도 등록되고, 네임스페이스는 ArgoCD가 만듭니다.

## 명령

```bash
cd infra/terraform/ephemeral
terraform init -backend=false        # AWS 없이 모듈만 받기
terraform fmt -check -recursive
terraform validate
tflint --chdir=. --config=../.tflint.hcl
trivy config .
terraform test                       # mock provider 시험 (AWS 호출 없음)

# 아래는 aws login 뒤, 사용자가 한 단계씩 실행
terraform init -backend-config="bucket=ai-care-tfstate-<계정 ID>"
terraform plan -out=ephemeral.tfplan
terraform apply ephemeral.tfplan     # 승인 후
aws eks update-kubeconfig --name ai-care --region ap-northeast-2
kubectl get nodes                    # app 2대 Ready
terraform destroy                    # 같은 날 삭제
```

## 파일 구조

```
infra/terraform/
├── bootstrap/            # (완료) state 버킷
├── persistent/           # (완료) VPC, RDS, S3, IAM 역할 등
└── ephemeral/
    ├── versions.tf  persistent.tf  network.tf  eks.tf
    ├── nodes.tf  pod_identity.tf  access.tf  outputs.tf
    └── tests/*.tftest.hcl
```

- 하위 모듈을 따로 만들지 않습니다. 외부 모듈은 `terraform-aws-modules/eks`만 씁니다(`21.30.2`로 고정, 12/4 기준 최신).

## 작성 규칙

`SPEC-tf-persistent.md`의 작성 규칙을 그대로 따릅니다. 특히:
- 계정 ID·ARN·서브넷 ID를 하드코딩하지 않습니다. 영구 묶음 출력값과 `data` 소스로 읽습니다.
- **AWS에 저장되는 값은 영어(ASCII)**, 한글은 검증된 설명 필드만(12/3 결정).
- 리소스 이름은 `ai-care-<용도>`, 클러스터 이름은 `ai-care`.

## 시험 (`terraform test`, AWS 호출 없음)

`mock_provider "aws"`로 plan만 돌리고, 영구 묶음 출력값은 `override_data`로 가짜 값을 넣습니다.

| 시험 | 확인 |
|---|---|
| 노드 | `app` t3.large 4/4/4, 두 AZ의 private 서브넷. `gpu` g5.xlarge 0/0/1, 두 AZ, taint 있음. `media` t3.medium 0/0/1, 두 AZ의 public 서브넷, taint 있음, 공인 IP 할당. 세 그룹 모두 IMDSv2 필수·hop limit 1 |
| media 보안 그룹 | 인바운드가 영상 포트 4개뿐이고 7880은 없음 |
| 네트워크 | NAT Gateway가 AZ마다 그 AZ의 public 서브넷에 하나씩, private 라우트 테이블마다 같은 AZ의 NAT로 가는 `0.0.0.0/0` 경로 |
| Pod Identity | 연결 개수와 네임스페이스·ServiceAccount·역할 조합이 위 표와 같음 |
| 접근 | Access Entry가 `stu01`과 GitHub Terraform 역할 두 개뿐 |

## 경계

- 항상: 위 명령이 모두 통과한 뒤 PR, 모듈·provider 버전 고정, 첫 생성·삭제 시험은 같은 날 삭제까지 확인
- 먼저 물어볼 것: 문서에 없는 유료 리소스 추가, 노드 사양·대수 변경, IAM·Access Entry 범위를 넓히기, API 엔드포인트 공개 범위
- 하지 않음: 사용자 대신 `apply`·`destroy` 실행, 영구 묶음 리소스 수정, 비밀값을 코드·state에 넣기, 팀원 Access Entry 추가(별도 승인)

## 완료 조건

- [x] `fmt`, `validate`, `tflint`, `terraform test`가 통과한다 (시험 6개)
- [x] `trivy config`의 높음·치명 지적이 없거나, 남긴 것마다 이유가 주석에 있다 (`eks.tf`·`nodes.tf` 주석)
- [x] (aws login 했을 때) `terraform plan`이 오류 없이 끝난다 (12/4, 72개 생성)
- [x] (승인 후) 사용자가 apply → `kubectl get nodes`에 app 노드 2대 Ready → 애드온 5개 ACTIVE → `terraform destroy`가 찌꺼기 없이 끝난다(NAT·EIP·ENI·보안 그룹이 남지 않음)
  - 12/4 첫 시험: 72개 생성, 노드 2대 Ready(v1.36.5, 2a private), 애드온 5개·`kube-system` Pod 12개 정상, Pod Identity 연결 15개. destroy 72개 뒤 남은 것은 persistent 리소스(media EIP, Prometheus EBS, RDS ENI·보안 그룹)뿐
- [x] 출력값이 `gitops`·`ci` 모듈이 쓸 값을 담는다

## 비용 (켜져 있는 동안, 추정)

| 항목 | 시간당 |
|---|---|
| EKS 컨트롤 플레인 | $0.10 |
| app t3.large ×4 | 약 $0.42 |
| NAT Gateway + EIP ×2 | 약 $0.13 |
| **합계** | **약 $0.65/시간, 10시간 켜면 약 $6.5** (ALB·ElastiCache 제외) |

- 첫 시험은 1~2시간 안에 만들고 지우므로 $1 안쪽입니다.
- GPU·media 노드는 0대라 비용이 없습니다. media를 1대 켜면 시간당 약 $0.05가 더해집니다. ALB는 `gitops` 모듈에서 Ingress를 만들 때 생깁니다.

## 작업 나누기 (team-lead 규칙)

| # | 작업 | 등급 | 담당 |
|---|---|---|---|
| E0 | `versions.tf`, `persistent.tf`, `.gitignore` 확인 | L1 | 주니어 |
| E1 | `network.tf`(NAT) + 시험 | L2 | 주니어 |
| E2 | `eks.tf`(클러스터·애드온), `nodes.tf`(노드 그룹 3개, launch template, media 보안 그룹) + 시험 | L3 | 시니어 |
| E3 | `pod_identity.tf`, `access.tf` + 시험 | L4 | 팀장 (권한) |
| E4 | `outputs.tf`, 전체 검증, 리뷰, 채점, 생성·삭제 시험 안내 | L4 | 팀장 |

담당은 착수할 때 `~/.claude/agent-evals/summary.md`의 등급으로 다시 정합니다.

## 열린 질문

1. ~~K8s 버전~~ → **12/4 결정: 1.36.** 서울 리전 표준 지원 중 최신이 1.37이라 그 바로 아래(인프라 7장 #11), 표준 지원 종료 2027-08-02로 프로젝트 기간 중 연장 지원 요금 없음. kind·kubectl도 1.36에 맞춥니다.
2. ~~ArgoCD 설치 위치~~ → **12/4 승인:** 인프라 3.13은 "Terraform이 클러스터, ArgoCD, 루트 앱까지 설치"입니다. 다만 루트 앱은 `ai-care-deploy` 저장소 내용과 읽기 권한이 있어야 동작합니다. 그래서 **이 모듈은 클러스터까지만 만들고, ArgoCD Helm 설치와 루트 앱은 `gitops` 모듈에서 이 묶음에 파일을 더하는 방식**을 제안합니다.
3. ~~media 노드 그룹~~ → **12/4 결정:** 이 묶음에 0대로 포함(위 "media 노드"). 영상 포트를 인터넷 전체에 여는 보안 그룹은 보안팀 검토 대상입니다. LiveKit 자체를 쓸지 대비책(저프레임 JPEG)으로 갈지는 3주차 말 LTE 시험으로 판단(3.20.6)하며, 대비책으로 가면 이 노드 그룹과 보안 그룹을 지웁니다.
4. **API 엔드포인트 공개 범위:** GitHub Actions 실행기 IP가 고정되지 않아 처음에는 전체 공개(인증은 IAM)로 시작합니다. 팀원 IP 제한은 보안 개선 후보로 보안팀 검토를 받습니다(3.3).
5. **GitHub Terraform 역할 권한:** 지금은 state와 RDS 시작·정지만 있습니다. 이 묶음을 CI가 만들고 지우려면 EKS·EC2 권한과, 모듈이 매일 만드는 IAM 역할 4개(클러스터 1, 노드 그룹 3)를 위한 IAM 역할 생성·삭제·PassRole 권한이 필요합니다. 이번 첫 시험은 `stu01`로 하고, 필요한 권한 목록은 `ci` 모듈에서 정해 보안팀 검토를 받습니다.
6. **hop limit 1과 EBS CSI:** **12/4 첫 시험에서 시작은 확인.** 컨트롤러 2개·노드 드라이버 2개가 재시작 없이 Running이고, 컨트롤러에 Pod Identity 자격 환경변수가 주입됐으며 리전을 IMDS가 아닌 `AWS_REGION`으로 받았습니다. 실제 볼륨 붙이기는 `gitops` 모듈에서 Prometheus EBS로 확인합니다(인프라 7장 #21).
