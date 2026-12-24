#!/usr/bin/env bash
# 격리 환경에서 긴급 워커 부하 시험(README.md). 만들기·지우기는 사용자 승인 뒤에만 실행한다.
#   infra/loadtest/cluster.sh up                 네임스페이스·시험용 DB·워커 만들기(terraform apply 뒤)
#   infra/loadtest/cluster.sh run --falls 10     시험 한 번(driver.mjs 옵션 그대로)
#   infra/loadtest/cluster.sh down               네임스페이스·시험용 DB·계정 지우기(그 뒤 terraform destroy)
#   infra/loadtest/cluster.sh left               남은 시험용 리소스 확인(읽기만)
set -euo pipefail
cd "$(dirname "$0")"
export AWS_REGION=ap-northeast-2
NS=loadtest
k() { kubectl -n "$NS" "$@"; }
case "$(kubectl config current-context)" in *:cluster/ai-care|*:cluster/ai-care-*) ;; *) echo "kube context 가 ai-care 클러스터가 아님"; exit 1 ;; esac
WORKER_IMAGE=$(kubectl -n app get deploy worker-emergency -o jsonpath='{.spec.template.spec.containers[0].image}')
DB_HOST=$(aws rds describe-db-instances --db-instance-identifier ai-care --query 'DBInstances[0].Endpoint.Address' --output text)

# Job 을 만들고 끝날 때까지 기다린 뒤 로그를 보이고, 실패했으면 1 로 끝낸다: job <네임스페이스> <이름> <초>  (매니페스트는 표준 입력)
job() {
  kubectl -n "$1" delete job "$2" --ignore-not-found >/dev/null
  kubectl apply -f - >/dev/null
  local end=$((SECONDS + $3)) state=""
  while [ $SECONDS -lt $end ] && [ -z "$state" ]; do
    state=$(kubectl -n "$1" get job "$2" -o jsonpath='{range .status.conditions[?(@.status=="True")]}{.type}{end}')
    # SuccessCriteriaMet 이 Complete 보다 먼저 붙으므로 끝난 상태만 인정
    case "$state" in *Complete*|*Failed*) ;; *) state=""; sleep 2 ;; esac
  done
  kubectl -n "$1" logs "job/$2" --tail=-1 || true
  case "$state" in *Complete*) ;; *) echo "Job $1/$2 실패 또는 시간 초과"; return 1 ;; esac
}

# RDS 마스터로 SQL 파일을 실행. 마스터 비밀은 platform 네임스페이스에 이미 있는 db-init-master 를 Job 이 읽기만 함
db_job() {
  kubectl -n platform create configmap loadtest-sql --from-file=sql="$1" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  printf '%s' "${DB_PW:-unused}" | kubectl -n platform create secret generic loadtest-db --from-file=password=/dev/stdin --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  local rc=0
  job platform loadtest-db 180 <<Y || rc=1
apiVersion: batch/v1
kind: Job
metadata: {name: loadtest-db, namespace: platform}
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 150
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 70, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: psql
          image: postgres:17-alpine
          env:
            - {name: PGHOST, value: "$DB_HOST"}
            - {name: PGDATABASE, value: postgres}
            - {name: PGSSLMODE, value: require}
            - {name: PGUSER, valueFrom: {secretKeyRef: {name: db-init-master, key: username}}}
            - {name: PGPASSWORD, valueFrom: {secretKeyRef: {name: db-init-master, key: password}}}
            - {name: PW, valueFrom: {secretKeyRef: {name: loadtest-db, key: password}}}
          command: [sh, -c, 'psql -v ON_ERROR_STOP=1 -v pw="\$PW" -f /sql/sql']
          resources: {requests: {cpu: 50m, memory: 64Mi}, limits: {memory: 128Mi}}
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
          volumeMounts: [{name: sql, mountPath: /sql}]
      volumes: [{name: sql, configMap: {name: loadtest-sql}}]
Y
  kubectl -n platform delete job/loadtest-db configmap/loadtest-sql secret/loadtest-db --ignore-not-found >/dev/null
  return $rc
}

# 시험용 네임스페이스에서 node 한 번 실행: node_job <이름> <이미지> <제한 초> <명령 JSON 배열>
node_job() {
  job "$NS" "$1" "$3" <<Y
apiVersion: batch/v1
kind: Job
metadata: {name: $1, namespace: $NS}
spec:
  backoffLimit: 0
  activeDeadlineSeconds: $3
  template:
    spec:
      restartPolicy: Never
      serviceAccountName: loadtest
      securityContext: {runAsNonRoot: true, runAsUser: 1000, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: main
          image: $2
          command: $4
          envFrom: [{secretRef: {name: env}}]
          env: [{name: DB_OUTBOX_POOL_MAX, value: "4"}, {name: FAKE_FCM_URL, value: "http://fake-fcm:8080"}]
          resources: {requests: {cpu: 200m, memory: 256Mi}, limits: {memory: 512Mi}}
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
          volumeMounts: [{name: tools, mountPath: /app/loadtest}, {name: ca, mountPath: /ca}]
      volumes: [{name: tools, configMap: {name: tools}}, {name: ca, secret: {secretName: fake-fcm-client}}]
Y
}

case "${1:-}" in
  up)
    # 다시 실행하면 시험용 DB 를 비우고 처음부터 만든다
    queue=$(terraform -chdir=terraform output -raw queue_url); dlq=$(terraform -chdir=terraform output -raw dlq_url)
    kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -
    k delete deploy worker fake-fcm --ignore-not-found --wait
    dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
    ./make-certs.sh "$dir"
    ca=$(kubectl -n app get deploy worker-emergency -o jsonpath='{.spec.template.spec.volumes[?(@.name=="rds-ca")].configMap.name}')
    kubectl -n app get configmap "$ca" -o jsonpath='{.data.rds-ca\.pem}' > "$dir/rds.pem"
    { cat "$dir/ca.pem"; cat "$dir/rds.pem"; } > "$dir/ca-all.pem"
    DB_PW=$(openssl rand -hex 24)
    cat db-down.sql db-up.sql > "$dir/db.sql"; db_job "$dir/db.sql"
    (umask 077; cat > "$dir/env" <<V
DB_URL=postgres://loadtest:$DB_PW@$DB_HOST:5432/loadtest?sslmode=verify-full
SQS_EMERGENCY_QUEUE_URL=$queue
SQS_EMERGENCY_DLQ_URL=$dlq
AWS_REGION=$AWS_REGION
AUTH_JWT_SECRET=$(openssl rand -hex 32)
NODE_EXTRA_CA_CERTS=/ca/ca.pem
V
    )
    apply() { "$@" --dry-run=client -o yaml | k apply -f - >/dev/null; }
    apply k create secret generic env --from-env-file="$dir/env"
    apply k create secret generic fake-fcm-tls --from-file="$dir/tls.key" --from-file="$dir/tls.crt"
    apply k create secret generic fake-fcm-client --from-file="$dir/service-account.json" --from-file=ca.pem="$dir/ca-all.pem"
    apply k create configmap tools --from-file=driver.mjs --from-file=fake-fcm.mjs
    k apply -f - <<'Y'
apiVersion: v1
kind: Service
metadata: {name: fake-fcm, namespace: loadtest}
spec: {selector: {app: fake-fcm}, ports: [{name: https, port: 443, targetPort: 8443}, {name: control, port: 8080}]}
Y
    export WORKER_IMAGE FCM_IP; FCM_IP=$(k get svc fake-fcm -o jsonpath='{.spec.clusterIP}')
    python3 -c 'import os,sys; print(os.path.expandvars(sys.stdin.read()))' < k8s.yaml | sed 's/^  replicas: 2$/  replicas: 0/' > "$dir/k8s.yaml"
    # 워커는 0개로 만들고, 표를 만든 뒤 2개로 늘림
    k apply -f "$dir/k8s.yaml" >/dev/null
    node_job migrate "$(kubectl -n app get deploy api -o jsonpath='{.spec.template.spec.containers[0].image}')" 180 '[node, dist/db/migrate.js, up]'
    k scale deploy worker --replicas=2 >/dev/null
    for d in fake-fcm redis worker; do k rollout status "deploy/$d" --timeout=120s; done
    ;;
  run)
    shift
    args=$(python3 -c 'import json,sys; print(json.dumps(["node","loadtest/driver.mjs",*sys.argv[1:]]))' "$@")
    from=$(date -u +%FT%TZ); rc=0
    top=$(mktemp); (while sleep 10; do k top pod -l app=worker --no-headers 2>/dev/null >> "$top"; done) & sampler=$!
    node_job driver "$WORKER_IMAGE" 1200 "$args" || rc=$?
    kill $sampler; wait $sampler 2>/dev/null || true; echo "-- 워커 자원 최댓값(10초마다 읽음)"
    awk '{c=$2+0; m=$3+0; if(c>C[$1])C[$1]=c; if(m>M[$1])M[$1]=m} END{for(p in C)print p, C[p]"m", M[p]"Mi"}' "$top"; rm -f "$top"
    echo "-- RDS CPU % (1분 최댓값. CloudWatch 는 몇 분 늦게 들어옴)"
    aws cloudwatch get-metric-statistics --namespace AWS/RDS --metric-name CPUUtilization --dimensions Name=DBInstanceIdentifier,Value=ai-care \
      --start-time "$from" --end-time "$(date -u +%FT%TZ)" --period 60 --statistics Maximum --query 'sort_by(Datapoints,&Timestamp)[].Maximum' --output text
    exit $rc
    ;;
  down)
    kubectl delete namespace "$NS" --ignore-not-found --wait --timeout=180s
    db_job db-down.sql
    echo "남은 것: terraform -chdir=infra/loadtest/terraform destroy"
    ;;
  left)
    kubectl get namespace "$NS" --ignore-not-found
    kubectl -n platform get job/loadtest-db configmap/loadtest-sql secret/loadtest-db --ignore-not-found
    aws sqs list-queues --queue-name-prefix ai-care-loadtest --query 'QueueUrls[]' --output text
    aws iam list-roles --query "Roles[?RoleName=='ai-care-loadtest'].RoleName" --output text
    aws eks list-pod-identity-associations --cluster-name ai-care --namespace "$NS" --query 'associations[].associationId' --output text
    ;;
  *) sed -n '2,7p' "$0"; exit 2 ;;
esac
