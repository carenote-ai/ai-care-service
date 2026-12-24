#!/usr/bin/env bash
# 가짜 FCM 용 인증서와 가짜 서비스 계정 키를 만든다. 모두 이 시험에서만 쓰는 값이고, 실제 Firebase 에는 통하지 않는다.
#   infra/loadtest/make-certs.sh <폴더>   → ca.pem tls.key tls.crt service-account.json
set -euo pipefail
mkdir -p "$1"; cd "$1"
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 7 -subj /CN=loadtest-ca 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout tls.key -out tls.csr -subj /CN=fcm.googleapis.com 2>/dev/null
openssl x509 -req -in tls.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 7 -out tls.crt \
  -extfile <(echo 'subjectAltName=DNS:fcm.googleapis.com,DNS:oauth2.googleapis.com') 2>/dev/null
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out sa.key 2>/dev/null
python3 - <<'P'
import json
json.dump({"type": "service_account", "project_id": "loadtest", "private_key_id": "loadtest", "private_key": open("sa.key").read(),
           "client_email": "loadtest@loadtest.iam.gserviceaccount.com", "client_id": "1", "token_uri": "https://oauth2.googleapis.com/token"}, open("service-account.json", "w"))
P
rm -f ca.key ca.srl tls.csr sa.key
chmod 644 ./*
