# bootstrap: Terraform state 버킷

`persistent/` 등 다른 묶음의 state를 담는 S3 버킷(`ai-care-tfstate-<계정 ID>`)과 전용 KMS 키(`alias/ai-care-tfstate`)를 만듭니다.

## 왜 별도 루트인가

state를 담을 버킷은 그 버킷이 생기기 전에는 backend로 쓸 수 없습니다. 그래서 `persistent/`와 분리해 **처음엔 로컬 state로 만들고**, 만든 뒤 같은 버킷으로 옮깁니다. 버킷은 `prevent_destroy`이고 한 번만 만듭니다.

## 순서 (AWS 로그인 후 사용자가 직접 실행)

1. 최초 생성 (로컬 state)
   ```bash
   cd infra/terraform/bootstrap
   terraform init
   terraform apply -var='admin_principal_arns=["<ARN 1>","<ARN 2>"]'
   terraform output state_bucket
   ```
2. state 이전: `versions.tf`의 `backend "s3"` 블록 주석을 풉니다. 그다음:
   ```bash
   terraform init -migrate-state -backend-config="bucket=<state_bucket 출력값>"
   ```
   이전이 끝나면 로컬 `terraform.tfstate*` 파일은 지웁니다(커밋 금지).
3. `persistent/`는 같은 버킷을 `terraform init -backend-config="bucket=<state_bucket 출력값>"`으로 씁니다.

## admin_principal_arns에 넣을 값

버킷에 접근할 수 있는 주체의 ARN입니다. 목록 밖 주체는 모든 s3 액션이 거부됩니다.

- 인프라 IAM 사용자 ARN (`arn:aws:iam::<계정 ID>:user/...`)
- GitHub Terraform 역할 ARN (`arn:aws:iam::<계정 ID>:role/...`)

계정 루트는 목록에 없어도 예외로 허용됩니다. 목록을 잘못 넣어 잠겨도 루트로 정책을 고칠 수 있게 하기 위해서입니다.
KMS 키 사용 권한은 키 정책의 기본값(계정 IAM 위임)을 따르므로, 위 주체에 `kms:*` 사용 권한이 IAM으로 필요합니다.

## 검증 (AWS 호출 없음)

```bash
terraform init -backend=false && terraform fmt -check -recursive && terraform validate && terraform test
tflint --chdir=. --config=../.tflint.hcl
trivy config .
```
