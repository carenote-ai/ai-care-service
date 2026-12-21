# Spec: LLM 게이트웨이(LiteLLM) + vLLM(GPU) + 정기 워커

## 목표

보고서 생성과 문서 추출이 운영에서 실제 LLM으로 동작하게 합니다. 워커는 LiteLLM 프록시 하나만 OpenAI 형식으로 부르고, LiteLLM이 vLLM(GPU) → Nova Lite → Haiku 순서로 보냅니다(결정 002, 인프라 구성 3.6). 같은 LiteLLM에 Titan 임베딩 모델도 등록해 RAG가 바로 쓸 수 있게 합니다.

- 이번 범위: LiteLLM(`llm` 네임스페이스), vLLM(g5.xlarge 1대), 정기 워커 `worker-regular`, Titan 임베딩 등록
- 단계: **A단계** LiteLLM + Bedrock + 정기 워커(12/11 전), **B단계** vLLM을 LiteLLM 맨 앞에 끼움. GPU가 꺼져 있으면 LiteLLM이 Bedrock으로 넘기므로 A단계만으로도 서비스는 동작합니다
- 검증 기준: 지금 운영에서 큐로 LLM을 쓰는 흐름은 PDF 업로드(`DOCUMENT_EXTRACT`)뿐이라 이것으로 확인합니다. 일일 보고서 배치(`REPORT_GENERATE`, #153)가 개발되면 같은 보고서 큐·`worker-regular`·LiteLLM `report`를 그대로 쓰므로 인프라 변경은 없습니다. 예외: 정기 작업을 k8s CronJob으로 만들면 CronJob 추가(Pod Identity `report-cronjob` 준비됨), 앱 안 스케줄러면 없음
- 범위 밖: RAG 본체(pgvector·색인·검색 API) → `SPEC-rag`, 정해진 시각 보고서 생성(#153, 풀스택)

## 지금 상태 (12/9 확인)

| 항목 | 상태 |
|---|---|
| Bedrock 모델 | 서울에서 `apac.amazon.nova-lite-v1:0`, `global.anthropic.claude-haiku-4-5-20251001-v1:0`, `global.anthropic.claude-haiku-5-5` 추론 프로필 ACTIVE. `amazon.titan-embed-text-v2:0` AUTHORIZED |
| IAM | Pod Identity 역할 `litellm`: Nova Lite·Claude Haiku(교차 리전), Titan V2(서울) 호출만 허용(persistent `iam.tf`). `worker-regular`·`report-cronjob`·`vllm` 연결도 있음(tf-ephemeral `pod_identity.tf`) |
| Secrets Manager | `litellm/master-key`만 있었음(값 없음) → 12/9 `salt-key`·`db`·`worker-key` 추가(#414), 4개 모두 값 입력 |
| 워커 코드 | 같은 `worker` 이미지. `WORKER_QUEUES=report`면 보고서 큐만 읽음(#357). LLM은 `LLM_PROVIDER`(비면 꺼짐, `mock`, 그 밖은 OpenAI 형식)·`LLM_BASE_URL`·`LLM_MODEL`·`LLM_API_KEY`(`packages/shared/src/documents/llm.ts`). `/chat/completions`는 코드가 붙임 |
| 보고서 큐에 넣는 곳 | PDF 업로드 → `DOCUMENT_EXTRACT`(운영 동작). 일일 보고서 `REPORT_GENERATE`는 명세상 매일 10:00 정기 작업(F-RPT-01, F-OPS-04)이 넣지만 미개발(#153). 지금은 로컬 CLI(`report:generate`)뿐 |
| 가명 처리 키 | `pseudonym/hmac-key` 보관함은 있지만 앱 코드가 아직 읽지 않음 → 이번 범위 밖 |
| app 노드 여유 | t3.large 2대, CPU 요청 65%·69%(남은 요청 약 1.2 vCPU), 메모리 요청 32%·40% |
| GPU | 노드 그룹 `gpu` g5.xlarge(A10G 24GB, 4 vCPU, 16GB) 0/0/1, taint `nvidia.com/gpu`, `AL2023_x86_64_NVIDIA`(tf-ephemeral `nodes.tf`). 온디맨드 G·VT 한도 4 vCPU(1대 가능, 12/9 사용자 확인) |
| GPU 부속 | NVIDIA device plugin 없음(클러스터에 DaemonSet 없음). 인프라 구성 3.6은 "2개 AZ 서브넷"이지만 `nodes.tf`는 서브넷 1개 |
| vLLM 이미지·가중치 | ECR `ai-care/vllm` 저장소만 있음. 모델 버킷 `models` 비어 있음(객체 0). 버킷 정책상 업로드는 VPC 안(클러스터 Job)에서만 |
| 다른 리전 GPU | 버지니아(us-east-1)에도 G·VT 4 vCPU 한도 있음(12/9 사용자). 서울에 g5 용량이 없을 때만 검토(아래 위험) |
| GPU 예산 | 크레딧 GPU 전용 약 $137, Budgets 알림 $120·$150, 리소스에 `budget=gpu` 태그(결정 003) |

## 구성

| 구성 | 종류 | 내용 |
|---|---|---|
| `litellm` (ns `llm`) | Deployment 2(app 노드 2대에 1개씩, `topologySpreadConstraints`), PodDisruptionBudget `minAvailable: 1`, Service `litellm:4000` | 이미지 `ghcr.io/berriai/litellm`(비루트 변형 여부는 구축 때 확인, 버전 태그 + digest 고정). 모델 목록은 설정 파일, 키·사용량은 RDS DB `litellm`(결정 3). 헬스 `/health/liveliness`·`/health/readiness` |
| LiteLLM 설정 | ConfigMap(`ai-care-deploy`) | 아래 "모델 목록" |
| `worker-regular` (ns `app`) | Deployment (`worker` 이미지) + KEDA `ScaledObject` 1~3대 | `WORKER_QUEUES=report`. 보고서 큐 길이로 확장(`aws-sqs-queue`, 대당 메시지 5개 기준에서 시작), `TriggerAuthentication`은 `podIdentity.provider: aws`(keda-operator 역할, `GetQueueAttributes` 권한 이미 있음, 3.18) |
| `vllm` (ns `llm`, B단계) | Deployment 1, Service `vllm:8000` | `gpu` 노드에만(toleration·nodeSelector `workload=gpu`, `nvidia.com/gpu: 1`). 이미지는 `vllm/vllm-openai` v0.35.0 amd64 digest를 ECR pull-through 캐시(`docker-hub/vllm/vllm-openai`)로 받음(12/11, 사람이 복사하지 않음). 시작 때 S3 `models`에서 가중치를 받아 로딩(initContainer), startupProbe 넉넉히(최대 20분) |
| NVIDIA device plugin (B단계) | DaemonSet(`gpu` 노드에만) | 버전 고정 Helm 차트를 ArgoCD 플랫폼 앱으로 |
| 가중치 받기 (B단계) | `vllm` initContainer | 버킷 `Qwen/Qwen3.5-9B/<판>/_COMPLETE`가 있으면 S3에서 받음. 없으면 Hugging Face에서 받아(NAT 경유 약 19GB, 처음 한 번) S3에 올리고 마지막에 `_COMPLETE`를 올림. 판을 바꾸면 경로가 달라져 다시 받음. 따로 업로드 Job을 두지 않음 → 역할 `vllm`이 ListBucket·GetObject·PutObject·AbortMultipartUpload(지우기 없음). 버킷 버전 관리는 꺼져 있어 덮어쓰면 되돌릴 수 없지만 판을 고정해 다시 받을 수 있음(12/11 사용자 결정) |
| LiteLLM DB | RDS 안 DB `litellm`, 계정 `litellm` | db-init Job에 Grafana(`grafana/db`)와 같은 방식으로 추가. LiteLLM이 시작할 때 자기 테이블을 만듦(Prisma 마이그레이션) |
| 비밀 (`llm` ns) | ExternalSecret | `litellm/master-key`(관리용), `litellm/salt-key`(DB에 저장하는 자격 증명 암호화, **한 번 정하면 바꾸지 않음**), `litellm/db`(→ `DATABASE_URL`) |
| 워커용 가상 키 | LiteLLM이 발급 | 마스터 키로 `report`·`report-fallback`·`chat`·`chat-fallback`·`embedding`만 쓸 수 있는 키(정기 워커와 api가 같이 씀, 12/21 `chat`·`chat-fallback` 추가)를 발급(키가 `report-fallback`을 허용하지 않으면 대체로 넘어가지 않음, 12/9 로컬 확인) → Secrets Manager `litellm/worker-key`에 저장 → `app` ns의 `LLM_API_KEY`. RAG는 별도 키 |

### 모델 목록 (LiteLLM `model_list`)

| 앱이 부르는 이름 | 실제 모델 | 용도 |
|---|---|---|
| `report` (B단계부터 1순위) | `openai/<모델>` @ `http://vllm.llm.svc.cluster.local:8000/v1` | GPU가 켜져 있을 때 |
| `report` 2순위 | `bedrock/apac.amazon.nova-lite-v1:0` | A단계 기본, GPU가 꺼지거나 실패하면 |
| `report` 3순위 | `bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0` | 그다음 대체(`fallbacks`) |
| `chat` 1·2순위, 3순위 `chat-fallback` | `report`와 같은 세 모델, 같은 순서 | 챗봇(F-CHAT-03, api가 직접 부름). 별칭을 나눠 관리자 선택(F-ADM-04)과 비용 기록이 경로별로 갈림(명세 부록 B 290·350번, 12/21). 12/21 api Pod에서 `chat` 200(GPU 꺼짐 → Nova Lite, 폴백 1회), `chat-fallback` 200(Haiku) |
| `embedding` | `bedrock/amazon.titan-embed-text-v2:0` | RAG 임베딩(1024차원) |

앱은 별칭만 압니다. 보고서·문서 추출은 `LLM_MODEL=report`, 챗봇은 `LLM_CHAT_MODEL=chat`, 관리자가 고를 수 있는 별칭은 `LLM_ALLOWED_MODELS=report,chat`(api). 모델을 바꿔도 앱 설정은 그대로입니다(결정 002 영향 1번).

### 생성 모델 기록과 품질 비교 (12/9 사용자 요구)

Bedrock과 vLLM의 보고서 품질을 비교할 수 있도록, 결과마다 **실제로 답한 모델**을 남깁니다(결정 002 "보고서에 실제로 생성한 모델 이름을 기록").

- 지금 앱은 `model_name`(`visits`·`reports`)에 설정값 `LLM_MODEL`을 넣습니다(`packages/shared/src/documents/llm.ts`의 `modelName: options.model`). 별칭 `report`를 쓰면 모두 `report`로 남아 구분되지 않습니다 → 앱이 응답의 `model`을 저장하도록 풀스택에 요청(#412)
- 인프라(12/9 확인): 응답 **본문 `model`은 별칭 `report` 그대로**이고, 실제 모델은 **응답 헤더 `x-litellm-model-name`**(예: `bedrock/apac.amazon.nova-lite-v1:0`), 대체로 넘어갔는지는 `x-litellm-attempted-fallbacks`에 옵니다. #412를 헤더 기준으로 고침. LiteLLM DB의 호출 기록(모델·토큰·지연)은 교차 확인용
- 비교 방법: 같은 평가 세트(`eval/`, `pnpm eval:documents`)를 GPU를 켠 상태(vLLM)와 끈 상태(Nova Lite)로 한 번씩 돌려 필드별 일치율을 비교

### 환경변수 (`worker-regular`)

| 이름 | 값 | 출처 |
|---|---|---|
| `WORKER_QUEUES` | `report` | 일반 값 |
| `S3_BUCKET`, `SQS_REPORT_QUEUE_URL` | 버킷 이름, 큐 주소 | ConfigMap `aws-endpoints`(키를 골라 읽음, 긴급 큐 주소는 넣지 않음) |
| `LLM_PROVIDER` | `litellm` | 일반 값 |
| `LLM_BASE_URL` | `http://litellm.llm.svc.cluster.local:4000/v1` | 일반 값 |
| `LLM_MODEL` | `report` | 일반 값 |
| `LLM_API_KEY` | 워커용 가상 키 | Secret(ExternalSecret, `litellm/worker-key`) |
| `DB_URL`, `REDIS_URL`, `FIELD_ENCRYPTION_KMS_KEY_ID`, `NODE_EXTRA_CA_CERTS`, 운영 알림 | worker-emergency와 같음 | 같음 |

## 작업 순서

1. ✅ (12/9, #414) persistent: 보관함 `litellm/db`·`litellm/salt-key`·`litellm/worker-key` 추가 PR → (사용자) apply, 값 입력(`master-key`는 `sk-` + `openssl rand -hex 32`, `salt-key`·`db`는 `openssl rand -hex 32`)
1-1. ✅ (12/9, deploy#24) db-init에 `litellm` DB·계정 추가(ai-care-deploy), 병합 뒤 Job 성공 확인
2. ✅ (12/9, deploy#25·#26·#27, 이미지는 ECR `ai-care/litellm` #421) `ai-care-deploy`: `manifests/litellm/base`(Deployment·Service·ConfigMap·ExternalSecret·SA) + `apps/services/litellm.yaml`, 서버 dry-run 후 PR
3. ✅ (12/9) 병합 뒤 클러스터 안에서 `report`·`embedding` 호출 1회씩 확인, 워커용 가상 키 발급 → (사용자) `litellm/worker-key`에 저장
4. ✅ (12/9, deploy#29) `ai-care-deploy`: `manifests/worker-regular/base` + 앱, PR
5. (12/9 범위 조정) `worker-regular` Pod 안에서 운영 환경변수로 `report` 200·`embedding` 403 확인으로 인프라 연동 확인 끝. PDF 업로드부터 추출까지는 풀스택이 업무 흐름(#153)을 정한 뒤 확인. 원래 내용: 병합 뒤 PDF 1건 업로드로 문서 추출이 LLM으로 끝나는지 확인 (A단계 끝)
6. NVIDIA device plugin 앱, vLLM 이미지 ECR 복사, 가중치는 vLLM 기동 때 S3에 없으면 받아 올림. `gpu` 노드 루트 디스크 100GB(AMI 기본 20GB로는 이미지 10GB·가중치 19GB가 안 들어감, 12/11). 버전: vLLM v0.35.0(`Qwen3_5ForConditionalGeneration` 지원), device plugin v0.20.2
7. (사용자) `infra-gpu-up` 실행 → vLLM 앱 배포, LiteLLM 1순위에 vLLM 추가. 시험이 끝나면 (사용자) `infra-gpu-down`
8. 보고서 1건을 vLLM으로 생성, GPU를 내렸을 때 Nova Lite로 넘어가는지 확인 (B단계 끝)
9. 이 스펙 완료 조건 체크, #370 갱신

## 완료 조건

- [x] `litellm`·`worker-regular` 앱 Synced/Healthy, 재시작 0, LiteLLM 2개가 서로 다른 노드에 있음(12/9. 롤아웃 때 한 노드로 모여 `matchLabelKeys: [pod-template-hash]` 추가, deploy#27)
- [x] 클러스터 안에서 `report` 호출이 Nova Lite 응답을 돌려줌(12/9). 기본을 막으면 Haiku로 넘어감: 운영에서 강제 실패 시험 파라미터는 위험 설정이라 켜지 않음. `report-fallback` 직접 호출 200 + 로컬에서 대체 시도 로그로 갈음
- [x] `embedding` 호출이 1024차원 벡터를 돌려줌(12/9)
- [x] LiteLLM DB에 호출 기록이 남고, 워커용 가상 키로는 `embedding` 등 허용하지 않은 모델을 부를 수 없음(403은 12/9 확인. 12/11 `/spend/logs` 44건: 12/9 11건, 12/10 `report` 34건. 클러스터를 두 번 다시 만든 뒤에도 남아 있음)
- [x] 클러스터를 지웠다 다시 만들어도 가상 키가 그대로 동작(DB·salt key 유지)(12/10 재생성 뒤 워커 호출 200, `/key/info`에 사용량 기록)
- [x] `worker-regular` 시작 로그에 `LLM_PROVIDER` 경고가 없음(12/9)
- [x] 보고서 큐에 메시지를 쌓으면 `worker-regular`가 2대 이상으로 늘고, 비면 1대로 돌아옴(Pending이면 기록)(12/10 PDF 20건 동시 업로드: HPA `11/5` → 3대, Pending 없음. 처리가 14초 만에 끝나 늘어난 파드는 일감을 받지 못함. 1대로 줄어든 시각은 기록하지 못함, 12/11 원복 뒤 1대)
- [x] 운영에서 PDF 1건 업로드 → 추출 결과가 `FAILED`가 아님(12/10 20건 중 10건 `EXTRACTED`, 모두 `model_name` Nova Lite. 나머지 10건 `INVALID_OUTPUT`은 출력 형식 문제로 #481)
- [x] 다음 날 아침 원복에 포함돼 정상(앱 wave 순서로 LiteLLM이 워커보다 먼저)(12/11 08:30 예약 infra-up 뒤 `litellm`·`worker-regular` Synced/Healthy, LiteLLM 2개가 서로 다른 노드, KEDA ScaledObject READY)
- [x] (B) GPU 노드에서 `nvidia.com/gpu: 1`이 잡히고 vLLM이 Ready, `report` 호출이 vLLM 모델 이름으로 응답(12/11 15:29, `x-litellm-model-name: openai/qwen3.5-9b`. 실제 PDF 추출도 `documents.model_name`이 같은 값)
- [x] (B) GPU 노드를 0대로 내리면 `report` 호출이 Nova Lite로 넘어감(12/11 `infra-gpu-down` 뒤 GPU 노드 0대에서 200, `bedrock/apac.amazon.nova-lite-v1:0`, `x-litellm-attempted-fallbacks: 1`)
- [ ] (B) GPU 비용이 `budget=gpu` 태그로 따로 집계됨 — gpu 노드 그룹의 인스턴스·볼륨·ENI에 `budget=gpu`(12/11 코드). 남은 일: 결제 콘솔에서 비용 할당 태그 `budget` 활성화(12/11 확인 시 `Inactive`, 사람), 다음 GPU 기동 하루 뒤 Cost Explorer에서 `budget=gpu` 확인
- [x] 실제로 답한 모델 확인(기본·대체 각 1회, 12/9): 본문 `model`이 아니라 헤더 `x-litellm-model-name`
- [x] (B) 평가 세트를 vLLM·Nova Lite로 돌려 실제로 답한 모델로 구분된 결과와 점수를 기록(12/11, 9건×3회): Qwen 91.4점·Nova Lite 89.1점, 스키마 통과 둘 다 27/27. 공통 감점(체온·메모 누락)은 프롬프트에 항목 이름 목록이 없어서 생김 → `llm-eval/README.md`
- [x] (B) Qwen3.5 9B 로딩 때 GPU·호스트 메모리 실측값과 쓴 설정(12/11, g5.xlarge A10G)
  - 설정: BF16(양자화 없음), `--max-model-len=8192`, `--language-model-only`, `--gpu-memory-utilization=0.9`, `--max-num-seqs=32`, `enableServiceLinks: false`
  - GPU: 가중치 16.71GiB, KV 캐시 2.20GiB(42,666 토큰, 8192 토큰 요청 동시 5.2개), CUDA graph 0.18GiB, `nvidia-smi` 20,030/23,028MiB
  - 호스트: vLLM 컨테이너 4,062Mi(`kubectl top`, limit 14Gi)
  - 시간: S3에서 가중치 받기 약 2.5분, 가중치 로드 131초, 엔진 준비 약 6초. 처음 한 번은 Hugging Face 받기 약 2.7분 + S3 올리기 약 2.8분이 더 걸림
  - `report` 호출 200, 0.54초, `x-litellm-model-name: openai/qwen3.5-9b`, 폴백 0회, thinking 출력 없음
  - 기동 실패 2건과 원인: ① `max_num_seqs (256) exceeds available Mamba cache blocks (97)` → `--max-num-seqs=32`(deploy #35) ② Service 이름 `vllm` 때문에 Kubernetes가 넣는 `VLLM_PORT=tcp://…`를 vLLM이 설정으로 읽음 → `enableServiceLinks: false`(deploy #36)
- [x] LiteLLM은 `llm`·`app` 네임스페이스 밖에서 부를 수 없음(확인 기록, 12/9): VPC CNI 네트워크 정책이 꺼져 있어(`enable-network-policy-controller=false`) NetworkPolicy는 적용되지 않음. 대신 모든 호출에 마스터 키나 가상 키가 필요해 키 없는 호출은 401

## 경계

- 항상: 모델 ID·키를 앱 코드에 넣지 않음(LiteLLM 설정에만), 이미지 버전 고정, 보안 설정(SPEC-apps "보안 설정") 동일 적용
- 먼저 묻기: GPU 노드 켜기·끄기 시간, 모델 추가·변경, IAM 변경, 비용이 생기는 설정
- 하지 않음: 마스터 키 출력·커밋, LiteLLM을 Ingress로 외부에 노출, 실제 사용자 데이터로 시험

## 결정 (12/9 모두 확정)

1. ~~vLLM(GPU)을 이번에 함께 올릴지~~ → **함께(12/9 사용자 결정)**. 12/11을 지키려고 A단계(Bedrock)를 먼저 끝내고 B단계로 vLLM
2. ~~대체 모델: Haiku 4.5 또는 Haiku 5.5~~ → **Haiku 4.5(12/9 사용자 결정)**. 대체는 장애 때만 쓰므로 더 싼 쪽
3. ~~LiteLLM DB 사용 여부~~ → **DB 사용(12/9 사용자 결정)**. 서비스별 가상 키(워커·RAG)와 모델별 사용량 기록. 비용 상한은 AWS Budgets(결정 003)도 함께 봅니다
4. ~~정기 워커 대수~~ → **KEDA 1~3대(12/9 사용자 결정)**. 대당 메시지 수 기준은 시험 뒤 조정
5. ~~LiteLLM 대수~~ → **2대(12/9 사용자 결정, 도식 원안)**. 노드마다 1개씩 두어 노드 하나가 빠져도 호출이 이어지게 함
6. ~~일일 보고서를 운영에서 누가 넣는지~~ → **#153(P0, 풀스택 담당자, 대기)이 맡음, 새 요청 없음**. 명세 04 F-RPT-01은 매일 10:00(KST) 정기 작업(F-OPS-04)이 `ACTIVE` 대상자마다 `REPORT_GENERATE`를 넣고, 서버가 꺼져 있었으면 켜질 때 보충하도록 정해 둠. 워커 처리(#116)는 있고 큐에 넣는 쪽만 미개발. #153 전까지 운영 LLM 호출은 PDF 추출(`DOCUMENT_EXTRACT`)뿐
7. ~~vLLM 모델~~ → **Qwen3.5 9B(12/9 사용자 결정, Apache-2.0, 공식 `Qwen/Qwen3.5-9B`)**. BF16 약 18GB라 A10G 24GB·호스트 16GB에서 빠듯함 → B단계에서 `--max-model-len`을 작게(시작 8192), 이미지 입력을 쓰지 않는 설정, 로딩이 실패하면 FP8(Ampere는 가중치만 8비트) 순서로 맞춤. 비교 후보 Kanana 1.5 8B·Qwen3 14B AWQ는 같은 PDF로 B단계 뒤 비교
8. ~~GPU를 언제 켜고 끄는지~~ → **필요할 때만(12/9 사용자 결정)**. 시험·시연 전에 사용자가 GitHub Actions `infra-gpu-up`(노드 1대 → GPU 등록 → vllm 1대 → Ready)을 실행하고 끝나면 `infra-gpu-down`(vllm 0대 → 노드 0대)을 실행함(12/11). 꺼져 있으면 LiteLLM이 Nova Lite로 넘김. 잊어도 밤 삭제로 꺼짐(하루 최대 약 $19). g5.xlarge 서울 약 $1.24/시간(제3자 가격 사이트 기준), 크레딧 약 $137 ≈ 110시간

## 위험

- **ECR 이미지 인덱스 수명 주기(12/9):** LiteLLM을 인덱스째 복사해 플랫폼별 매니페스트가 태그 없음 → 1일 뒤 삭제될 수 있어 amd64 매니페스트에 태그를 붙였음(deploy#30). 12/11부터 외부 이미지(LiteLLM, vLLM)는 ECR pull-through 캐시(persistent `ecr.tf`)로 받아 손으로 복사·태그하지 않음. 캐시가 지워져도 다음에 받을 때 원본에서 다시 가져옴
- **서울 g5 용량 부족(InsufficientInstanceCapacity):** 그동안은 LiteLLM이 Bedrock으로 넘기므로 서비스는 멈추지 않습니다. 오래 이어지면 버지니아 GPU를 검토합니다. 그때는 클러스터 밖 별도 구성이 되고, 보고서(건강 정보)가 국외로 나가므로 보안팀 확인이 먼저입니다
- **LiteLLM 시작이 DB에 묶임:** 아침 원복 때 db-init(wave)보다 먼저 뜨면 재시작을 반복하다 DB가 준비되면 풀립니다. 앱 wave를 db-init 뒤로 둡니다. `readOnlyRootFilesystem`에서 Prisma가 동작하는지 구축 때 확인합니다
- **app 노드 CPU 여유:** 남은 CPU 요청 약 1.2 vCPU를 LiteLLM 2대·정기 워커 1~3대가 나눠 씁니다. 워커가 3대로 늘면 Pending이 날 가능성이 높습니다. 구축 때 실제 사용량을 보고 요청값을 줄이거나, app 노드를 늘리는 것(비용, 사용자 결정)을 검토합니다
- **Qwen3.5 9B 메모리:** BF16 가중치 약 18GB가 GPU 24GB·호스트 16GB에 빠듯합니다(인프라 구성 3.6). 로딩이 안 되면 문맥 길이를 줄이고, 그래도 안 되면 FP8로 바꿉니다. FP8 품질 차이는 보고서 몇 건으로 확인합니다
