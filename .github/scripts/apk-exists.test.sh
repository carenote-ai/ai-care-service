#!/usr/bin/env bash
# apk-exists.sh 시험 (이슈 #225). 가짜 aws 명령으로 head-object 응답별 판단을 확인합니다. 실행: bash .github/scripts/apk-exists.test.sh
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# 가짜 aws: FAKE_MODE에 따라 head-object 결과를 흉내 냅니다.
cat >"$work/aws" <<'FAKE'
#!/usr/bin/env bash
case "$FAKE_MODE" in
  found) echo '{"ContentLength": 123}'; exit 0 ;;
  403) echo "An error occurred (403) when calling the HeadObject operation: Forbidden" >&2; exit 254 ;;
  404) echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 254 ;;
  network) echo "Could not connect to the endpoint URL: \"https://test-bucket-123.s3.ap-northeast-2.amazonaws.com/care-app/1.apk\"" >&2; exit 255 ;;
  creds) echo "Unable to locate credentials. You can configure credentials by running \"aws configure\"." >&2; exit 253 ;;
  expired) echo "An error occurred (ExpiredToken) when calling the HeadObject operation: The provided token has expired." >&2; exit 254 ;;
  500) echo "An error occurred (500) when calling the HeadObject operation: Internal Server Error" >&2; exit 254 ;;
esac
FAKE
chmod +x "$work/aws"

fail=0
check() {
  local mode="$1" want_out="$2" want_code="$3"
  local out code err
  out="$(FAKE_MODE="$mode" AWS_CLI="$work/aws" "$here/apk-exists.sh" test-bucket-123 care-app/1.apk 2>"$work/err")"
  code=$?
  err="$(cat "$work/err")"
  if [[ "$out" == "$want_out" && "$code" == "$want_code" ]] && ! grep -q test-bucket-123 <<<"$err"; then
    echo "ok   $mode -> '${out}' (종료 $code)"
  else
    echo "FAIL $mode -> '${out}' (종료 $code), 기대 '${want_out}' (종료 $want_code)"; echo "$err"
    fail=1
  fi
}

check found exists 0
check 403 missing 0
check 404 missing 0
check network "" 1
check creds "" 1
check expired "" 1
check 500 "" 1

# 인자가 모자라면 사용법 오류
if "$here/apk-exists.sh" only-one >/dev/null 2>&1; then echo "FAIL 인자 검사"; fail=1; else echo "ok   인자 검사"; fi

exit $fail
