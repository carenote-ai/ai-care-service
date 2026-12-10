#!/usr/bin/env bash
# APK 업로드 전 중복 확인 (이슈 #225, F-OPS-07).
# 사용법: apk-exists.sh <버킷> <키>   예: apk-exists.sh "$APK_BUCKET_NAME" care-app/10203.apk
# 출력(stdout): exists(이미 있음, 올리지 않음) 또는 missing(없음, 올림). 그 밖의 실패는 종료 코드 1로 워크플로를 멈춥니다.
#
# 업로드 역할에는 s3:ListBucket이 없어 파일이 없을 때도 S3가 404 대신 403을 줍니다. 그래서 403과 404를 둘 다 "없음"으로 봅니다.
# 네트워크 오류·자격 증명 오류 같은 그 밖의 실패는 "없음"으로 보지 않습니다(같은 버전을 덮어쓰지 않게).
# 버킷 이름에는 계정 ID가 들어 있어 이 스크립트는 버킷 이름을 출력하지 않습니다. 시험용으로 AWS_CLI에 가짜 명령을 줄 수 있습니다.
set -uo pipefail

if [[ $# -ne 2 || -z "$1" || -z "$2" ]]; then
  echo "사용법: apk-exists.sh <버킷> <키>" >&2
  exit 2
fi
bucket="$1"
key="$2"
aws_cli="${AWS_CLI:-aws}"

err_file="$(mktemp)"
trap 'rm -f "$err_file"' EXIT

if "$aws_cli" s3api head-object --bucket "$bucket" --key "$key" >/dev/null 2>"$err_file"; then
  echo "exists"
  exit 0
fi

# AWS CLI는 HeadObject 실패를 "An error occurred (403) when calling the HeadObject operation: Forbidden" 형태로 알립니다.
# 오류 문장에 버킷 이름이 들어갈 수 있어 원문은 버킷 이름을 가린 뒤에만 보여 줍니다.
if grep -Eq '\((403|404)\) when calling the HeadObject operation' "$err_file"; then
  echo "missing"
  exit 0
fi

echo "head-object가 403·404가 아닌 이유로 실패했습니다(키: $key). 업로드하지 않고 멈춥니다." >&2
sed "s/${bucket//\//\\/}/<버킷>/g" "$err_file" >&2
exit 1
