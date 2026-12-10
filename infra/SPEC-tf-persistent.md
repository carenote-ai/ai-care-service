# Spec: tf-persistent (영구 묶음 Terraform)

## 목표

매일 지우고 다시 만드는 클러스터와 달리 **프로젝트 내내 남는 AWS 리소스**를 Terraform 코드로 정의합니다(인프라 1.2·3.1). 일회용 묶음(`tf-ephemeral`)이 이 묶음의 출력값을 읽어 클러스터를 올립니다.

- 이번 범위(12/1 결정): **코드 작성과 AWS 없이 할 수 있는 검증까지**. `terraform apply`, 계정 설정 변경은 하지 않습니다. `terraform plan`은 사용자가 `aws login`을 했을 때만 실행합니다.
- 근거: `../docs/04-infra/인프라_구성.md` v0.7의 1.2, 3.1~3.4, 3.7, 3.8, 3.10, 3.12, 3.16, 3.17

## 리소스

| 파일 | 리소스 | 핵심 설정 (근거 절) |
|---|---|---|
| `bootstrap/` (별도 루트) | state 버킷, state용 KMS 키 | 퍼블릭 차단, SSE-KMS, HTTPS만, 버전 관리(이전 버전 30일), 인프라 IAM 사용자·Terraform 역할만 접근. 처음엔 로컬 state로 만들고 같은 버킷으로 옮김 (3.1) |
| `network.tf` | VPC 2 AZ, public·private 서브넷, S3 게이트웨이 엔드포인트 | NAT 없음(일회용). `terraform-aws-modules/vpc` (3.3) |
| `kms.tf` | 서비스용 KMS 키 1개 | `data` 버킷, Secrets Manager, RDS 저장 암호화. 키 회전 켬 (3.10, 3.16) |
| `s3.tf` | `data`, `models`, `obs` 버킷 | 3.10 표 그대로. `data`: SSE-KMS + Bucket Key, 버전 관리(이전 버전 30일, PDF 원본 경로 1일), `tmp/video/` 1일 삭제. `obs`: 14일 삭제. 공통: 퍼블릭 차단, HTTPS만, 미완료 멀티파트 7일 정리. **객체 읽기·쓰기만** S3 게이트웨이 엔드포인트 경유로 제한(버킷 관리 API는 막지 않음, Terraform·관리자 잠김 방지) |
| `ecr.tf` | `fe`, `api`, `worker`, `dlq-handler`, `mock-119`, `vllm` | 태그 불변, 푸시 시 스캔, 최근 20개 유지, 태그 없는 이미지 1일 (3.12) |
| `sqs.tf` | 큐 4개 | 3.8 표 그대로: 긴급 가시성 30초, 보고서 300초, 긴급 DLQ 300초, 보존 4일/DLQ 14일, redrive `maxReceiveCount` 3, SSE-SQS (`infra/local/elasticmq.conf`와 같은 값) |
| `secrets.tf` | Secrets Manager 보관함 | 3.16 대상 목록, 이름 `ai-care/<용도>`. **값은 넣지 않음**(state에 비밀이 남지 않게) |
| `dns.tf` | Route 53 호스팅 영역, ACM 와일드카드 인증서(DNS 검증) | 도메인은 변수 `domain_name`(구입 전이라 기본값 없음) (3.4) |
| `rds.tf` | RDS PostgreSQL 17 | **다중 AZ 인스턴스 배포**, `manage_master_user_password`, KMS 암호화, `deletion_protection`, `rds.force_ssl`, 자동 백업, app 노드 private 서브넷 CIDR에서만 5432 (3.7) |
| `storage.tf` | Prometheus용 EBS 20GB(gp3, app 노드 AZ 고정). media용 EIP는 3주차 말 LiveKit 도입 때 더함(12/7 삭제) | (3.2, 3.15, 3.20) |
| `iam.tf` | Pod Identity 역할(3.17 표), GitHub OIDC 공급자, ECR 푸시 역할, Terraform 역할 | Pod Identity 역할은 신뢰 대상 `pods.eks.amazonaws.com`. ECR 푸시는 `main` 브랜치에서만. Terraform 역할 권한 범위는 보안팀 검토 대상 (3.13, 3.17) |
| `alarms.tf` | SNS 토픽(운영팀 메일), CloudWatch 경보 2개, RDS 이벤트 구독 | 클러스터 밖 운영 알림 두 번째 경로. 긴급 큐·긴급 DLQ 적체, RDS 장애·장애 조치. 수신 메일은 변수 `ops_alert_emails`(코드에 적지 않음) (3.15, 12/2 안건 25번) |
| `outputs.tf` | 일회용 묶음이 읽을 값 | VPC·서브넷 ID, 역할 ARN, 큐 URL, 버킷 이름, RDS 엔드포인트, EBS 볼륨 ID, 영역 ID, 인증서 ARN |

- 리전 `ap-northeast-2`. 모든 리소스에 공통 태그 `project=ai-care`, `bundle=persistent`, `budget=infra`(비용 집계, GPU는 `budget=gpu`).
- 영구 묶음에 실수로 지우면 안 되는 것(state 버킷, RDS, S3, EBS)은 `prevent_destroy`를 겁니다.
- AWS Budgets 알림(6.3)은 계정 설정 변경이라 이번 범위에서 뺍니다. 별도 승인 후 추가합니다.

## 명령

```bash
cd infra/terraform/persistent
terraform init -backend=false        # AWS 없이 모듈만 받기
terraform fmt -check -recursive
terraform validate
tflint --recursive
trivy config .                       # 잘못된 보안 설정 검사
terraform test                       # mock provider 시험 (AWS 호출 없음)
terraform plan                       # aws login 했을 때만
```

## 파일 구조

```
infra/terraform/
├── bootstrap/            # state 버킷 (한 번만, 로컬 state → 같은 버킷으로 이전)
├── persistent/
│   ├── versions.tf       # terraform >= 1.10, aws provider 고정, S3 backend(use_lockfile)
│   ├── variables.tf      # region, domain_name, github_org/repo, app_az 등
│   ├── network.tf  kms.tf  s3.tf  ecr.tf  sqs.tf  secrets.tf
│   ├── dns.tf  rds.tf  storage.tf  iam.tf  alarms.tf  outputs.tf
│   └── tests/*.tftest.hcl
└── .tflint.hcl
```

- 하위 모듈을 따로 만들지 않고 관심사별 파일로 나눕니다. 외부 모듈은 `terraform-aws-modules/vpc`만 씁니다(버전 고정).

## 작성 규칙

- 리소스 이름은 `ai-care-<용도>`, Terraform 식별자는 snake_case.
- 계정 ID·ARN을 하드코딩하지 않습니다(`data.aws_caller_identity` 사용).
- 비밀값을 Terraform으로 만들지 않습니다. 기본값이 있는 변수에 비밀을 두지 않습니다.
- IAM 정책은 `aws_iam_policy_document`로 쓰고, 리소스 ARN을 최소 범위로 지정합니다. `*` 리소스는 AWS가 리소스 단위 권한을 지원하지 않을 때만, 주석으로 이유를 적습니다.
- 주석은 한국어, 식별자·키는 영어.
- **AWS에 저장되는 값은 영어(ASCII)로 씁니다**(12/3 결정, 모든 Terraform 묶음 공통). 서비스마다 문자 제한이 달라 `validate`·mock 시험이 잡지 못하고 apply에서야 실패합니다(12/3 EC2 보안 그룹 설명이 ASCII만 받아 실패).
  - 대상: `description`, `comment`, 태그 값, 리소스 이름 등 AWS API로 보내는 문자열
  - 한글 그대로: `#` 주석, `variable`·`output`의 `description`(AWS로 가지 않음)
  - 예외: 사람이 읽는 설명 필드 중 **우리 계정에서 한글로 생성이 확인된 것만** 허용합니다. 이름·태그 값·정책에 쓰이는 값은 예외로 두지 않습니다. 새 필드는 apply로 확인한 뒤 아래 표에 추가합니다.

    | 한글 허용 필드 | 확인 |
    |---|---|
    | CloudWatch `aws_cloudwatch_metric_alarm.alarm_description` | 12/3 persistent apply |
    | KMS `aws_kms_key.description` | 12/2 bootstrap, 12/3 persistent apply |
    | ECR 수명주기 정책 규칙 `description` | 12/3 persistent apply |
    | Route 53 `aws_route53_zone.comment` | 12/3 콘솔 생성 영역 가져오기 |

## 시험 (`terraform test`, AWS 호출 없음)

`mock_provider "aws"`로 plan만 돌려 아래를 확인합니다.

| 시험 | 확인 |
|---|---|
| SQS | 큐 4개, 가시성 30/300초, 보존 4일/14일, 두 큐의 redrive가 각 DLQ와 `maxReceiveCount` 3 |
| S3 | 세 버킷 모두 퍼블릭 차단, `data`는 KMS 암호화·버전 관리, 수명주기 규칙(1일·14일·30일·7일) |
| ECR | 6개, 모두 `IMMUTABLE`, 푸시 시 스캔 |
| RDS | `multi_az = true`, `deletion_protection = true`, `storage_encrypted = true`, `manage_master_user_password = true`, 퍼블릭 접근 없음 |
| IAM | Pod Identity 역할의 신뢰 대상이 `pods.eks.amazonaws.com`, ECR 푸시 역할 신뢰 조건이 `main` 브랜치 |
| 경보 | 운영 메일 구독, 긴급 큐 60초·긴급 DLQ 120초 경보, RDS 이벤트에 정지·시작 알림 없음 |

## 경계

- 항상: 위 명령이 모두 통과한 뒤 PR, provider·모듈 버전 고정, `trivy config`에서 높음 이상 지적은 고치거나 이유를 주석으로 남김
- 먼저 물어볼 것: 문서에 없는 유료 리소스 추가, IAM 권한 범위를 문서보다 넓히기, 리전·AZ 변경
- 하지 않음: `terraform apply`·`destroy`, AWS 계정 설정 변경, 비밀값을 코드·state에 넣기, state 파일 커밋

## 완료 조건

- [x] `fmt`, `validate`, `tflint`, `terraform test`가 통과한다(`persistent` 10개, `bootstrap` 2개)
- [x] `trivy config`의 높음·치명 지적이 없거나, 남긴 것마다 이유가 주석에 있다
- [x] 출력값이 `tf-ephemeral`이 쓸 값을 모두 담는다
- [x] (aws login 했을 때) `terraform plan`이 오류 없이 끝난다 (12/3 plan·apply 완료)

## 작업 나누기 (team-lead 규칙)

| # | 작업 | 등급 | 담당 |
|---|---|---|---|
| P0 | `versions.tf`, `variables.tf`, `.tflint.hcl`, 공통 태그, `.gitignore` | L1 | 주니어 |
| P1 | `network.tf`, `ecr.tf`, `sqs.tf` + 각 시험 | L2 | 주니어 |
| P2 | `secrets.tf`, `dns.tf`, `storage.tf`, `kms.tf` | L2 | 주니어 |
| P3 | `s3.tf`(엔드포인트 제한 정책 포함), `rds.tf` + 시험 | L3 | 주니어 (P2 뒤 L3 승급으로 재배정) |
| P4 | `bootstrap/` | L3 | 시니어 |
| P5 | `iam.tf` (권한·신뢰 정책) | L4 | 팀장 |
| P6 | `outputs.tf`, 전체 검증, 리뷰, 채점 | L4 | 팀장 |

## 열린 질문

1. ~~도메인~~ (12/1 `carenote-ai.cloud`로 확정, `domain_name` 기본값과 인프라 문서 3.4 반영. 12/1 구입 완료. apply 뒤 네임서버를 Route 53으로 바꾸고 `aws_acm_certificate_validation`을 추가)
2. ~~로컬 도구 설치~~ (12/1 완료: terraform·trivy는 brew, tflint는 Homebrew에서 빠져 GitHub 릴리스 v0.66.0을 체크섬 확인 후 설치)
3. Terraform 역할(GitHub OIDC)의 권한: 지금은 state 접근과 RDS 시작·정지만 있습니다. EKS·노드·NAT 권한은 `tf-ephemeral`에서 필요한 범위를 정해 추가하고 보안팀 검토를 받습니다.
4. ~~정기 워커 S3 권한~~ (12/1 `data` 읽기·쓰기로 결정, 인프라 문서 3.10·3.17과 `iam.tf` 반영)
5. `pdf_original_prefix`(PDF 원본·추출 텍스트 경로 접두사)는 `documents/`입니다(`packages/shared/src/documents/storage.ts`, 12/10 #482에서 실제 경로로 맞춤).
6. S3 객체 접근을 VPC 엔드포인트로만 허용하므로, vLLM 가중치는 클러스터 안 Job으로 `models` 버킷에 올립니다(노트북에서 직접 올릴 수 없음).
7. 콘솔에서 먼저 만든 것을 Terraform으로 가져오기(12/2 인수인계)
   - [x] Route 53 호스팅 영역: `dns.tf`의 `import` 블록
   - [x] SES 도메인 인증(`aws_sesv2_email_identity`): 서울 리전, DKIM 인증 완료 상태 (12/4 `ses.tf`의 `import`)
   - [x] DKIM CNAME 3개, DMARC TXT(`p=none`): Route 53 레코드 (12/4 `ses.tf`의 `import`)
   - 테스트 수신자 메일 인증과 SES 샌드박스는 계정 설정이라 Terraform 밖에 둡니다.
