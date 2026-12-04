# bootstrap: Terraform state 버킷

`persistent/` 등 다른 묶음의 state를 담는 S3 버킷(`ai-care-tfstate-<계정 ID>`)과 전용 KMS 키(`alias/ai-care-tfstate`)를 만듭니다.

- 현재 계정: 12/2 생성 완료. state는 그 버킷의 `bootstrap/terraform.tfstate`에 있습니다.
- 다른 계정에서 처음부터 만들 때는 아래 "새 계정에서 재현하기"를 따릅니다.

## 왜 별도 루트인가

state를 담을 버킷은 그 버킷이 생기기 전에는 backend로 쓸 수 없습니다. 그래서 `persistent/`와 분리해 **처음엔 로컬 state로 만들고**, 만든 뒤 같은 버킷으로 옮깁니다. 버킷은 `prevent_destroy`이고 계정마다 한 번만 만듭니다.

## 이미 만든 계정에서 쓰기

다른 폴더나 다른 Mac에서 이어서 작업할 때는 버킷 이름만 넘기면 S3의 state를 받아 씁니다.

```bash
terraform init -backend-config="bucket=ai-care-tfstate-<계정 ID>"
```

## 새 계정에서 재현하기

AWS 로그인 계정이 루트가 아닌 작업용 IAM 사용자인지 먼저 확인합니다. 루트로 진행하지 않습니다.

```bash
aws sts get-caller-identity --query Arn --output text
```

### 1. 콘솔에서 먼저 할 일 (Terraform 밖)

아래는 Terraform 코드에 없어서 계정마다 손으로 만듭니다. 12/1~12/2 첫 계정에서 콘솔·CLI로 진행한 항목입니다.

| 항목 | 내용 | 비고 |
|---|---|---|
| 루트 보호 | 루트 MFA, 루트 액세스 키 없음 | 루트는 이후 쓰지 않음 |
| 작업용 IAM 사용자 | 인프라 작업 사용자(첫 계정: `stu01`) | Terraform 실행 주체. `admin_principal_arns`에 넣음 |
| 팀원 IAM 사용자·그룹 | 파트별 그룹, MFA 강제 정책, 계정 별칭 | 새 사용자는 첫 비밀번호 변경 뒤 MFA 강제 그룹에 넣음. 액세스 키는 만들지 않음 |
| 도메인 | `carenote-ai.cloud` | 도메인은 계정이 아니라 구입처에 있음. 3번에서 네임서버를 새 계정 영역으로 바꿈 |
| SES | 테스트 수신자 메일 인증 | 샌드박스 유지. 도메인 인증과 DKIM·DMARC 레코드는 `persistent/ses.tf`가 만듦 |
| Bedrock | Nova Lite, Claude Haiku 모델 접근 확인 | 서울 리전, 교차 리전 추론 |

### 2. state 버킷 만들기 (이 폴더)

`versions.tf`에는 `backend "s3"`가 켜져 있습니다. 새 계정에는 아직 버킷이 없으므로, 처음 한 번만 임시로 로컬 backend를 씁니다.

1. 임시 로컬 backend 파일을 만듭니다. `*_override.tf`라 `.gitignore`로 커밋되지 않습니다.
   ```bash
   printf 'terraform {\n  backend "local" {}\n}\n' > backend_override.tf
   ```
2. 초기화하고, 계획을 파일로 저장해 검토합니다(`9 to add`).
   ```bash
   terraform init
   ```
   ```bash
   terraform plan -var='admin_principal_arns=["arn:aws:iam::<계정 ID>:user/<작업 사용자>"]' -out=bootstrap.tfplan
   ```
3. 검토한 계획을 그대로 적용합니다.
   ```bash
   terraform apply bootstrap.tfplan
   ```
4. 임시 파일을 지우고 state를 새 버킷으로 옮깁니다. `copy existing state` 질문에 `yes`.
   ```bash
   rm backend_override.tf
   ```
   ```bash
   terraform init -migrate-state -backend-config="bucket=ai-care-tfstate-<계정 ID>"
   ```
5. S3의 state를 읽는지 확인합니다(리소스 9개).
   ```bash
   terraform state list
   ```
6. 로컬에 남은 파일을 지웁니다. 원본은 S3에 있고 버전 관리로 30일 복구할 수 있습니다.
   ```bash
   rm -f terraform.tfstate terraform.tfstate.backup bootstrap.tfplan
   ```

### 3. persistent 묶음 전후에 할 일

- 호스팅 영역과 SES 도메인 인증은 `persistent`가 새로 만듭니다. 첫 계정은 콘솔에서 먼저 만든 뒤 `import`로 가져왔고(12/3~12/4), 가져온 뒤 `import` 블록은 지웠습니다.
  - 새 계정 콘솔에 이미 같은 영역이나 SES 인증이 있으면, 그것을 지우거나 `import` 블록을 잠시 넣어 가져옵니다. 그대로 apply하면 같은 이름의 영역이 하나 더 생깁니다.
- `persistent`는 같은 버킷으로 초기화합니다.
  ```bash
  terraform init -backend-config="bucket=ai-care-tfstate-<계정 ID>"
  ```
- `persistent` apply 뒤 구입처에서 도메인의 네임서버를 새 영역의 NS 4개로 바꿉니다(`terraform output route53_zone_id`로 영역을 찾아 NS 확인). NS가 퍼지면 ACM 인증서와 SES DKIM 인증이 자동으로 완료됩니다.
- `persistent` apply로 GitHub Terraform 역할이 생기면, 그 ARN을 `admin_principal_arns`에 더해 이 폴더를 다시 plan·apply합니다.

### 4. persistent 뒤에 손으로 할 일

- Secrets Manager 보관함(`ai-care/*`)은 Terraform이 만들지만 **값은 넣지 않습니다.** 값은 AWS CLI로 넣습니다(인프라 3.16).
- vLLM 가중치는 S3 엔드포인트 제한 때문에 클러스터 안 Job으로 `models` 버킷에 올립니다.

## admin_principal_arns에 넣을 값

버킷에 접근할 수 있는 주체의 ARN입니다. 목록 밖 주체는 모든 s3 액션이 거부됩니다.

- 인프라 IAM 사용자 ARN (`arn:aws:iam::<계정 ID>:user/...`)
- GitHub Terraform 역할 ARN (`arn:aws:iam::<계정 ID>:role/...`)

계정 루트는 목록에 없어도 예외로 허용됩니다. 목록을 잘못 넣어 잠겨도 루트로 정책을 고칠 수 있게 하기 위해서입니다(루트 사용은 승인 후에만).
KMS 키 사용 권한은 키 정책의 기본값(계정 IAM 위임)을 따르므로, 위 주체에 `kms:*` 사용 권한이 IAM으로 필요합니다.

## 검증 (AWS 호출 없음)

```bash
terraform init -backend=false && terraform fmt -check -recursive && terraform validate && terraform test
tflint --chdir=. --config=../.tflint.hcl
trivy config .
```
