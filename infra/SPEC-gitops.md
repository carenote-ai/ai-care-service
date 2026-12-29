# Spec: gitops (ArgoCD와 클러스터 안 구성)

## 목표

매일 새로 만드는 클러스터에 **ArgoCD 하나만 설치하면 나머지가 Git 내용대로 저절로 올라오게** 합니다(인프라 1.2, 3.13, 3.14).

- 근거: `../docs/04-infra/인프라_구성.md` v0.7의 1.2, 3.4, 3.13~3.20, 6장. `SPEC-tf-ephemeral.md`의 Pod Identity 표와 열린 질문 2(ArgoCD를 이 모듈이 ephemeral 묶음에 더함)
- 이번 범위: 코드 작성, AWS 없이 할 수 있는 검증(렌더링·스키마 검사·kind), 사용자가 직접 실행하는 EKS 시험
  - apply·destroy와 Secrets Manager 값 입력은 사용자가 승인한 뒤 직접 합니다.
  - 아침·밤 자동화 워크플로는 `ci` 모듈에서, 알림 규칙과 대시보드는 `observability` 모듈에서 만듭니다.
- **12/11 중간 점검 전에 1·2단계(아래)를 끝내 Grafana URL을 낼 수 있게** 합니다.

### 단계

| 단계 | 내용 | 목표일 |
|---|---|---|
| 1. 기반 | ArgoCD(Terraform Helm), 루트 앱, 네임스페이스·LimitRange, cert-manager, LB Controller, ESO, external-dns, metrics-server, KEDA, 확인용 `hello` 앱(ALB·인증서·DNS 끝까지 확인) | 12/8 |
| 2. 모니터링 | kube-prometheus-stack(영구 EBS 재부착, Grafana DB는 RDS), Alloy + Loki | 12/10 |
| 3. 서비스 | 우리 앱 Kustomize(base, `eks`·`kind` overlay), Redis, LiteLLM, 모의 119. **풀스택 이미지가 ECR에 올라온 뒤** | 풀스택 일정 |
| 4. 나중 | Tempo(3~4주차), LiveKit(3주차 말 LTE 시험 후), vLLM(4~5주차 GPU 창), MLOps(`ml-filter`, 승인 시) | 각 일정 |

이 스펙은 1·2단계를 자세히 정하고, 3·4단계는 자리(폴더·순서·규칙)만 정합니다.

## 구성

```
[Terraform: ephemeral 묶음]  EKS ─▶ helm_release argocd ─▶ helm_release argocd-apps(루트 앱)
                                                           │ Git 읽기(ai-care-deploy)
                                                           ▼
[ArgoCD 루트 앱: root/eks]  apps/*.yaml 을 순서(sync wave)대로
  wave -1 namespaces(+LimitRange)
  wave 0  cert-manager, external-secrets
  wave 1  aws-load-balancer-controller, cluster-secret-store, external-dns, metrics-server, keda,
          db-init(RDS DB·계정 Job), monitoring-base(Prometheus PV, Grafana 비밀)
  wave 2  kube-prometheus-stack, loki, alloy, (tempo)
  wave 3  redis, litellm, (vllm)          ← 3·4단계
  wave 4  services(api, workers, fe, …), hello, (livekit)
```

### 저장소별 파일

| 위치 | 파일 | 내용 |
|---|---|---|
| ai-care-service `infra/terraform/ephemeral/` | `argocd.tf` (신규) | `helm` 공급자(EKS 출력값 + `aws eks get-token`), `helm_release.argocd`, `helm_release.argocd_apps`(루트 앱 1개) |
| 같은 곳 | `versions.tf` (수정) | `helm` 공급자 버전 고정. lock 파일 갱신 |
| 같은 곳 | `tests/argocd.tftest.hcl` (신규) | 루트 앱 경로·저장소 주소·차트 버전 확인(mock) |
| ai-care-service `infra/scripts/` | `argocd-repo-secret.sh` (신규) | 저장소 읽기 키를 Secrets Manager에서 꺼내 ArgoCD 저장소 Secret으로 넣음(열린 질문 1) |
| ai-care-deploy | 아래 "저장소 구조" | ArgoCD 앱, 차트 값, 매니페스트, kind 정의 |

### ai-care-deploy 저장소 구조 (인프라 3.14 + 이번에 더한 것)

```
ai-care-deploy/
├── root/
│   ├── eks/kustomization.yaml     # 루트 앱이 읽는 곳: apps/ 중 EKS에서 쓸 앱 목록
│   └── kind/kustomization.yaml    # kind 시험용 목록(AWS 연동 앱 제외)
├── apps/                          # ArgoCD Application (앱 1개 = 파일 1개)
│   ├── platform/                  # namespaces, cert-manager, lb-controller, external-secrets, cluster-secret-store,
│   │                              # external-dns, metrics-server, keda
│   ├── monitoring/                # kube-prometheus-stack, loki, alloy, (tempo)
│   ├── media/                     # (livekit)
│   └── services/                  # hello, (services, redis, litellm, mock-119, vllm)
├── charts-values/<앱>/values.yaml # 외부 Helm 차트 값
├── manifests/                     # 차트가 아닌 우리 YAML
│   ├── namespaces/                # 네임스페이스 6개 + LimitRange (argocd 제외)
│   ├── cluster-secret-store/      # ESO ClusterSecretStore, ArgoCD admin 비밀번호 ExternalSecret
│   ├── monitoring-base/           # 영구 EBS 정적 PV, Grafana 비밀 ExternalSecret(12/7)
│   ├── db-init/                   # RDS DB·계정 만드는 Job(멱등, ArgoCD Sync 훅)
│   └── hello/                     # 확인용 앱(Deployment, Service, Ingress)
├── services/                      # 우리 앱 Kustomize (3단계)
│   ├── base/
│   └── overlays/{eks,kind}/
├── kind/cluster.yaml              # kind 클러스터 정의(K8s 1.36)
└── README.md                      # 구조, 순서, 시험 방법
```

## 앱별 결정 (1·2단계)

차트 버전은 12/4 `helm search repo` 기준 최신입니다. **정확한 버전을 고정**하고 올릴 때만 PR로 바꿉니다(3.14).

| 앱 | 차트 (버전) | 네임스페이스 | wave | 핵심 값 (근거) |
|---|---|---|---|---|
| ArgoCD | `argo/argo-cd` `10.20.4` (v3.6.4) | `argocd` | Terraform | dex·notifications·applicationSet 끔(메모리). 웹 화면은 `argocd.carenote-ai.cloud`(공유 ALB, 허용 IP만, 12/11). Ingress와 허용 IP는 ai-care-deploy `argocd-ingress` 앱이 관리. CLI는 `port-forward`. 자동 동기화 + prune + selfHeal |
| 루트 앱 | `argo/argocd-apps` (버전은 구현 시 고정) | `argocd` | Terraform | `root/eks` 경로, 대상 리비전 `main` |
| namespaces | 매니페스트 | - | -1 | `app`·`llm`·`media`·`monitoring`·`platform`·`ml` + LimitRange(3.19). `argocd`는 Terraform(Helm)이 만듦(여기 두면 밤 삭제 때 ArgoCD 자신이 지워짐). `security`는 보안팀 요청 시 |
| cert-manager | `jetstack/cert-manager` `v1.21.3` | `platform` | 0 | `crds.enabled: true`. 리소스는 LimitRange 기본값. LB Controller 웹훅 인증서 발급·갱신(12/7) |
| LB Controller | `eks/aws-load-balancer-controller` `3.7.1` | `platform` | 1 | `region`·`vpcId` 직접 입력(hop limit 1, 3.17). SA `aws-load-balancer-controller`. `enableCertManager: true`, `enableServiceMutatorWebhook: false`(NLB 미사용). cert-manager 대기용 `retry` 10회(12/7) |
| ESO | `external-secrets/external-secrets` `2.15.0` | `platform` | 0 | SA `external-secrets`. Pod Identity라 SecretStore에 `auth` 없음(3.17) |
| ClusterSecretStore | 매니페스트 | - | 1 | Secrets Manager, 서울 리전, 갱신 1시간(3.16) |
| external-dns | `external-dns/external-dns` `1.24.0` | `platform` | 1 | Route 53, `domainFilters=[carenote-ai.cloud]`, **`policy=upsert-only`**, `txtOwnerId=ai-care`(열린 질문 3) |
| metrics-server | `metrics-server/metrics-server` `3.14.0` | `platform` | 1 | 기본값 |
| KEDA | `kedacore/keda` `2.21.1` | `platform` | 1 | SA `keda-operator`. 스케일 대상은 3단계 |
| kube-prometheus-stack | `prometheus-community/kube-prometheus-stack` `94.4.2` | `monitoring` | 2 | 아래 "Prometheus 영구 볼륨", 컨트롤 플레인 수집 끔, 보존 30일·20GB, Node Exporter toleration(gpu·media), Grafana DB는 RDS `grafana`(3.15) |
| Loki | `grafana/loki` `7.7.0` | `monitoring` | 2 | 단일 실행 모드, S3 `obs`, 보존 14일, SA `loki`(3.15-b). PVC 없음, `/var/loki`는 emptyDir(재시작 때 S3에 아직 안 올라간 몇 분 로그는 잃을 수 있음) |
| db-init | 매니페스트(Job) | `platform` | 1 | ArgoCD Sync 훅, 멱등. RDS 마스터 비밀(ESO, 이름 `rds!db-…`)로 `grafana` 계정·DB, `aicare`의 `vector` 확장. `CREATE DATABASE … OWNER`는 PG16+에서 마스터가 그 역할로 SET ROLE 해야 해서 쓰지 않고 마스터 소유 DB에 CONNECT·public 스키마 CREATE를 줌. 시간 제한 15분, 앱 `retry`. `grafana_ro`·`ml_job`·`mlflow`는 비밀값을 넣은 뒤 더함 |
| monitoring-base | 매니페스트 | `monitoring` | 1 | 정적 PV `prometheus-ebs`(claimRef로 Prometheus PVC만), ExternalSecret `grafana-admin`·`grafana-db` |
| Alloy | `grafana/alloy` `1.16.0` | `monitoring` | 2 | DaemonSet, Pod 로그 → Loki |
| hello | 매니페스트 | `app` | 4 | 확인용. `hello.carenote-ai.cloud` Ingress. 1단계 확인 후 지움 |

- 4단계 버전 메모(12/4): `grafana/tempo` `1.24.4`, `livekit/livekit-server` `1.9.0`.
- K8s 1.36 지원 여부는 각 차트 문서와 kind 1.36 시험으로 확인합니다(완료 조건).

### 진입점 (ALB 1개 공유, 3.4)

모든 Ingress에 같은 값을 붙입니다.

| annotation | 값 |
|---|---|
| `alb.ingress.kubernetes.io/group.name` | `ai-care` |
| `alb.ingress.kubernetes.io/scheme` | `internet-facing` |
| `alb.ingress.kubernetes.io/target-type` | `ip` |
| `alb.ingress.kubernetes.io/certificate-arn` | persistent 출력 `acm_certificate_arn` (와일드카드, 12/4 ISSUED 확인) |
| `alb.ingress.kubernetes.io/listen-ports` | `[{"HTTP":80},{"HTTPS":443}]` |
| `alb.ingress.kubernetes.io/ssl-redirect` | `443` |
| `alb.ingress.kubernetes.io/ssl-policy` | `ELBSecurityPolicy-TLS13-1-2-2021-06` (TLS 1.2 이상) |

- `ingressClassName: alb`. 계정 ID·VPC ID·인증서 ARN은 비밀이 아니어서 Git에 적습니다. 비밀번호·키는 적지 않습니다(3.14).
- Grafana Ingress는 2단계에서 `grafana.carenote-ai.cloud`로 엽니다. 로그인 필수입니다.

### Prometheus 영구 볼륨 (3.15)

| 항목 | 값 |
|---|---|
| 볼륨 | persistent 출력 `prometheus_ebs_volume_id`(gp3 20GB, `ap-northeast-2a`) |
| PV | 정적 PV, `persistentVolumeReclaimPolicy: Retain`, `storageClassName: ""`, CSI `ebs.csi.aws.com`, nodeAffinity로 2a |
| PVC | 차트의 `storageSpec`이 같은 이름의 PV를 `volumeName`으로 지정 |
| 동적 생성 | **기본 StorageClass를 만들지 않습니다.** PV가 없는 PVC는 Pending으로 멈춰, 매일 지워지지 않는 EBS가 몰래 생기는 일을 막습니다 |
| 밤 삭제 | Prometheus를 먼저 정상 종료(1.2). PV가 Retain이라 볼륨은 남습니다 |

### 비밀값 (3.16)

| 비밀 | 보관 | 들어가는 곳 |
|---|---|---|
| ArgoCD admin 비밀번호 | `ai-care/argocd/admin-password`(있음). 값은 **bcrypt 해시** | ESO ExternalSecret이 `argocd-secret`에 합침(`creationPolicy: Merge`). ESO가 뜨기 전 몇 분은 ArgoCD 초기 비밀번호 |
| ai-care-deploy 읽기 자격 증명 | `ai-care/argocd/repo-key` (**신규, persistent 변경**). 값은 GitHub App JSON `{appId, installationId, privateKey}` | `argocd-repo-secret.sh`가 ArgoCD 저장소 Secret(`githubApp*` 필드)으로 넣음(열린 질문 1) |
| Grafana admin 비밀번호 | `ai-care/grafana/admin-password`(있음) | ExternalSecret → 차트 `admin.existingSecret` |
| Grafana DB 계정 | `ai-care/grafana/db`(있음). 값은 문자열 그대로(랜덤 32자) | ExternalSecret → `db-init`(계정 비밀번호 설정)과 Grafana `GF_DATABASE_PASSWORD` |
| RDS 마스터 비밀 | RDS 관리(있음) | `db-init` Job만 사용. `grafana` DB·계정을 멱등하게 만듦 |

- persistent 변경(비밀 보관함 2개 추가)은 별도 PR과 apply 승인을 받습니다. ESO 역할은 이미 `ai-care/*`를 읽을 수 있어 IAM 변경은 없습니다.

## 아침·밤 순서

**아침** — `infra/scripts/morning.sh`가 이 순서대로 한 번에 하고, 모든 앱이 `Synced/Healthy`가 될 때까지 최대 20분 기다립니다(12/8). `ci` 모듈 워크플로는 `--yes`로 부릅니다
1. RDS 시작
2. `terraform apply`(ephemeral): 클러스터 → ArgoCD → 루트 앱
3. `infra/scripts/argocd-repo-secret.sh`: 저장소 읽기 키를 넣음. 그 전까지 루트 앱은 "저장소 접근 실패"로 재시도하며 기다립니다
4. ArgoCD가 wave 순서대로 설치. 루트 앱 `Synced/Healthy` 확인

**밤 (ALB 찌꺼기 방지가 핵심)** — `infra/scripts/teardown.sh`가 이 순서대로 한 번에 합니다(12/7)
0. **루트 앱 자동 동기화를 끔.** selfHeal이 켜져 있으면 지운 하위 앱을 루트 앱이 바로 다시 만듭니다
1. Ingress를 가진 앱(`services`, `hello`, Grafana가 든 `kube-prometheus-stack`)을 먼저 지움. 스크립트는 Ingress의 ArgoCD 추적 annotation(`argocd.argoproj.io/tracking-id`)에서 앱 이름을 찾습니다
2. **ALB·대상 그룹이 사라졌는지 확인**. LB Controller가 살아 있어야 ALB를 지우므로, 루트 앱을 한 번에 지우면 LB Controller가 먼저 사라져 ALB가 남을 수 있습니다. 스크립트는 `elbv2.k8s.aws/cluster=ai-care` 태그가 붙은 ALB·대상 그룹·보안 그룹이 0개가 될 때까지 기다립니다(10분 제한)
3. 루트 앱 삭제(모든 앱에 `resources-finalizer.argocd.argoproj.io`가 있어 하위 리소스도 지워짐)
4. `terraform destroy`(ephemeral). 실패하면 VPC CNI가 남긴 ENI(ai-care 클러스터 태그, `available` 상태)를 지우고 한 번 더 합니다(노드 보안 그룹 삭제가 `DependencyViolation`으로 막힘, 12/22) → RDS 정지(`--keep-rds`면 건너뜀)

사람이 실행할 때는 destroy 확인을 묻고, `ci` 모듈 워크플로는 `--yes`로 부릅니다. 이미 끝난 단계는 건너뛰므로 중간에 멈추면 다시 실행합니다.

**wave는 만드는 순서만 정합니다.** 루트 앱은 하위 앱이 Healthy가 될 때까지 기다리지 않습니다(argocd-cm에 Application health 설정 없음). 앞 wave 앱이 준비되어야 하는 앱(LB Controller → cert-manager)은 `retry`로 기다립니다.

### 12/7 첫 배포에서 바뀐 것

- **LB Controller 웹훅 인증서 → cert-manager:** 차트 기본값은 렌더링마다 CA를 새로 만듭니다(`genCA`). ArgoCD가 다시 렌더링하면서 웹훅 `caBundle`만 바뀌어, 파드 인증서(Secret `aws-load-balancer-tls`)와 짝이 깨졌습니다. 그 결과 API 서버의 웹훅 호출이 `x509: certificate signed by unknown authority`로 실패했고, Service를 만드는 앱 5개가 동기화에 실패했습니다. `ignoreDifferences`로 막는 방법(ai-care-deploy PR #3)은 웹훅 수가 바뀌면 빈 항목이 생기는 문제가 있어, cert-manager로 바꿨습니다(PR #4). ESO·KEDA는 파드가 실행 중에 인증서를 만들어 같은 문제가 없습니다.
- **Service 웹훅 끔:** `type: LoadBalancer`(NLB)를 쓰지 않습니다. 켜 두면 LB Controller가 고장 날 때 모든 Service 생성이 막힙니다.
- **모니터링 2단계 배포에서 막힌 곳(ai-care-deploy PR #6~#8):**
  - RDS 마스터 비밀 `key`에 ARN 끝 임의 접미사(`-XXXXXX`)까지 넣어 AccessDenied. 이름만 씁니다.
  - 비밀이 없으면 Job Pod가 `CreateContainerConfigError`로 멈춰 Sync 훅이 끝나지 않고, 고친 커밋이 적용되지 않았습니다. 진행 중 동기화를 중단(`kubectl -n argocd patch application <앱> --type merge -p '{"status":{"operationState":{"phase":"Terminating"}}}'`)해서 풀었고, Job에 `activeDeadlineSeconds: 900`을 넣었습니다.
  - Loki PVC를 끄면 `/var/loki`가 읽기 전용이라 시작 실패 → emptyDir.
  - Grafana가 `db-init`보다 먼저 접속하면 `password authentication failed`로 재시작을 반복합니다. 계정이 생기면 다음 재시작에 정상이 됩니다(재시작 간격 최대 5분).
  - Loki가 뜨기 전 Alloy가 보낸 로그는 재시도 후 버려집니다(첫 배포 때 hello 시작 로그가 빠짐).
  - 12/8 아침: ESO 웹훅이 뜨기 전에 `db-init`이 동기화되어 ExternalSecret 생성이 실패했는데 Sync 훅 Job은 만들어져 멈췄습니다. ExternalSecret을 wave -1로 옮겨(ai-care-deploy PR #10·#11) 생성이 실패하면 Job을 만들지 않고 재시도합니다. 웹훅을 0개로 내리는 시험으로 확인했습니다. ArgoCD는 ExternalSecret health를 보지 않으므로 값이 늦게 오는 경우는 kubelet 재시도에 맡깁니다.
  - EBS CSI 역할에 서비스 키(KMS) 권한이 없어 Prometheus 볼륨을 붙일 수 없어 persistent에 더했습니다(ai-care-service PR #254).
- **ArgoCD admin 비밀번호:** 해시는 `read -rs`로 입력받아 만듭니다(`-r`이 없으면 `\`가 지워짐). 두 번 입력해 비교하고, 넣기 전에 `htpasswd -vb`로 검증합니다. 로그인 5회 실패 시 5분 잠금(ArgoCD 기본값)입니다.

## 메모리 (app 노드 t3.large×2, 쓸 수 있는 양 약 14GB, 3.15-b)

| 묶음 | requests 합계 (출발값) |
|---|---|
| ArgoCD (repo-server·controller·server·redis) | 약 0.8GB |
| platform (cert-manager·LBC·ESO·external-dns·metrics-server·KEDA) | 약 0.8GB |
| kube-prometheus-stack | 약 1.5GB |
| Loki·Alloy | 약 0.8GB |
| **1·2단계 합계** | **약 3.9GB** (시스템 약 1.5GB 별도) |

- 3단계 앱과 LiteLLM·Redis를 더해도 약 8~10GB로 들어간다는 기존 계산(3.15-b)과 맞습니다. 모든 Pod에 requests·limits를 적습니다(3.18).

## 명령

```bash
# 렌더링·스키마 검사 (AWS 없이, ai-care-deploy에서)
helm template <앱> <차트> --version <버전> -f charts-values/<앱>/values.yaml | kubeconform -kubernetes-version 1.36.0 -strict -ignore-missing-schemas
kubectl kustomize root/eks | kubeconform -kubernetes-version 1.36.0 -strict -ignore-missing-schemas

# kind 시험 (AWS 연동 앱 제외)
kind create cluster --config kind/cluster.yaml
kubectl apply -k root/kind   # 또는 kind에 ArgoCD를 설치해 같은 경로로

# Terraform (ai-care-service infra/terraform/ephemeral)
terraform fmt -check && terraform validate && terraform test
```

## 작성 규칙

- 공통 규약과 `SPEC.md`의 규칙을 따릅니다. ServiceAccount 이름은 `SPEC-tf-ephemeral.md`의 Pod Identity 표와 같게 씁니다.
- 앱 파일 하나 = ArgoCD Application 하나. `syncPolicy.automated{prune, selfHeal}`, `syncOptions: [CreateNamespace=false, ServerSideApply=true]`(네임스페이스는 namespaces 앱이 만듦).
- AWS에 저장되는 값(태그, ALB 이름 등)은 ASCII만 씁니다(공통 규약의 AWS 값 언어 규칙).
- 주석은 한국어로 씁니다.

## 시험

| 수준 | 내용 |
|---|---|
| 정적 | 모든 차트 `helm template` + `kubeconform`(1.36), `kubectl kustomize root/eks`·`root/kind` 성공 |
| Terraform | `argocd.tf` mock 시험: 루트 앱이 `ai-care-deploy`의 `root/eks`를 가리키고, 차트 버전이 고정돼 있음 |
| kind | namespaces, metrics-server, KEDA, kube-prometheus-stack(PV 없이), Loki(파일 저장), hello(Ingress 없이)가 Ready |
| EKS (사용자 실행) | 아래 완료 조건 |

## 경계

- 항상: 차트 버전 고정, 모든 Pod에 requests·limits, 비밀값은 ESO로만, 밤 삭제는 Ingress 앱 → ALB 확인 → 루트 앱 순서
- 먼저 묻기: persistent 변경(비밀 보관함 추가)과 apply, Secrets Manager 값 입력, 그 밖의 도구 설치, ArgoCD·Grafana의 외부 공개, 팀원 Access Entry
- 절대 안 함: Git에 비밀값 커밋, 기본 StorageClass 생성, ArgoCD를 상시 인터넷에 공개, 루트 앱 없이 Ingress만 지우기

## 완료 조건

- [x] `helm template`·`kubeconform`(1.36)·`kubectl kustomize` 모두 통과 (12/7, 2단계 차트 포함)
- [x] `terraform test` 통과(argocd 포함), `fmt`·`validate` 통과 (12/11 ephemeral: 9 passed, `argocd_ingress_ip_only` 포함)
- [ ] kind 1.36에서 AWS 연동이 없는 앱이 Ready
- [x] (승인 후, 사용자 실행) apply → 루트 앱 `Synced/Healthy`, wave 순서대로 설치 (12/7, 앱 10개 모두 `Synced/Healthy`)
- [x] `https://hello.carenote-ai.cloud`가 열림: HTTP → HTTPS 전환, TLS 1.2 이상, Route 53 레코드를 external-dns가 만듦 (12/7: 301 전환, TLS 1.1 거부·1.2 200, A·AAAA·TXT 레코드)
- [x] ESO: ClusterSecretStore `Valid`, ArgoCD admin 비밀번호가 Secrets Manager 값으로 바뀜 (12/7)
- [x] `kubectl top nodes` 동작(metrics-server) (12/7)
- [x] Prometheus가 영구 EBS를 붙여 뜨고, destroy → apply 뒤에도 전날 지표가 남아 있음(열린 질문 6 마무리) — 12/8 확인: 12/7 17:00 KST `count(up)`=19, 가장 오래된 데이터 12/7 16:58 KST. Loki도 12/7 로그(S3) 조회됨
- [x] Grafana가 `grafana.carenote-ai.cloud`에서 로그인 후 열리고, 설정이 RDS `grafana` DB에 남음 — 12/8 확인: admin 계정 생성 시각이 12/7 그대로
- [x] Loki에서 전날 로그가 검색됨(S3 `obs`) (12/8: destroy → apply 뒤 12/7 로그 조회, 위 Prometheus 항목)
- [x] 밤 순서대로 지운 뒤 ALB·대상 그룹·LB Controller가 만든 보안 그룹이 남지 않음, `terraform destroy` 성공 (12/10 `infra-down` run 48512922192: `ALB·대상 그룹 0개, 보안 그룹 0개`, `Destroy complete! Resources: 74 destroyed.`)

## 열린 질문

1. ~~ArgoCD가 private 저장소(ai-care-deploy)를 읽는 방법~~ → **12/4 결정: apply 후 스크립트.**
   - 결정안: 읽기 전용 deploy key를 Secrets Manager `ai-care/argocd/repo-key`에 두고, apply 뒤 스크립트가 Secret으로 넣습니다. Terraform state에 비밀이 남지 않습니다. 대신 아침에 한 단계가 늘어납니다(`ci`가 자동화).
   - **12/4 변경: deploy key → GitHub App.** 조직 설정에서 deploy key가 꺼져 있어 등록이 거부됐습니다(HTTP 422). 조직 정책을 넓히는 대신 Contents 읽기 전용 GitHub App을 ai-care-deploy 하나에만 설치합니다. ArgoCD는 App 개인키로 1시간짜리 토큰을 받아 읽습니다. 그래서 저장소 주소는 HTTPS(`https://github.com/carenote-ai/ai-care-deploy.git`)로 통일합니다. App 생성·설치는 조직 owner 작업입니다(`docs/04-infra/GitHub_App_ArgoCD_설정_가이드.md`). 인프라 3.13의 CI 쓰기용 deploy key도 같은 이유로 막히므로 `ci` 모듈에서 쓰기용 App을 따로 정합니다.
   - 대안 A: Terraform이 키를 읽어 ArgoCD 값으로 넘깁니다. 단계는 줄지만 키가 ephemeral state에 남습니다(state는 KMS 암호화, 접근은 stu01·GitHub 역할만).
   - 대안 B: ai-care-deploy를 public으로 바꿉니다. 비밀값이 없는 구조라 가능하고, 무료로 main 보호 규칙도 쓸 수 있습니다. 대신 계정 ID·VPC ID·구성이 공개됩니다. 보안팀 의견이 필요합니다. → **12/24 public으로 전환.** ArgoCD는 지금처럼 GitHub App 자격 증명으로 읽습니다.
2. **main 보호 규칙:** ai-care-service·ai-care-deploy 모두 private + 무료 플랜이라 GitHub이 보호 규칙을 허용하지 않습니다(12/4 API 확인). 3.19의 "PR 필수, 검사 통과 필수"는 지금 **팀 약속으로만** 지켜집니다. 팀 공유가 필요합니다. → **12/24:** 두 저장소 모두 public입니다. ai-care-deploy는 main 보호 규칙(PR 필수, 배포 App만 예외)을 켰고, ai-care-service는 아직 켜지 않아 팀 약속으로 지킵니다.
3. ~~external-dns 정책~~ → **12/4 결정: `upsert-only`.** 추천은 `upsert-only`(만들고 고치기만, 지우지 않음)입니다. 밤에 ALB가 사라지면 레코드는 죽은 주소를 가리킨 채 남지만, 다음 날 아침 덮어씁니다. `sync`는 지우기까지 해서 깔끔하지만, 밤 삭제 순서가 어긋나면 레코드가 지워지지 않거나 순서에 의존하게 됩니다.
4. ~~도구 설치~~ → **12/4 승인:** kind와 kubeconform을 Homebrew로 설치합니다.
5. **CI 역할 권한(`SPEC-tf-ephemeral` 열린 질문 5의 연장):** Terraform이 Helm으로 ArgoCD를 설치하려면 CI 역할도 클러스터 관리자 Access Entry가 필요합니다(이미 등록됨). 추가 AWS 권한은 없습니다.
