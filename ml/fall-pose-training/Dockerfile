# ml 이미지(ECR ai-care/ml): MLflow 서버와 MLOps k8s Job 공용(#774). 빌드 컨텍스트는 저장소 루트입니다(build.yml).
# 명령은 매니페스트가 정합니다(MLflow 서버: mlflow server ..., Job: python -m ...).
# 베이스는 Amazon Linux 2023 minimal. python:3.12-slim(Debian)은 수정판이 없는 OS 취약점이 남아 바꿈(#1082).
# torch·onnxruntime 휠이 glibc 용이라 Alpine 은 쓸 수 없음. 태그와 digest 로 고정하고 Dependabot 이 새 digest PR 을 엶
FROM public.ecr.aws/amazonlinux/amazonlinux:2023-minimal@sha256:115cd96018a95d1e173735e9f947986b0fe2bd6015e4e3f6e9dea9130f303c65 AS build
RUN microdnf install -y python3.12 python3.12-pip && microdnf clean all
RUN python3.12 -m venv /opt/venv
COPY ml/fall-pose-training/requirements-job.txt .
RUN /opt/venv/bin/pip install --no-cache-dir --disable-pip-version-check -r requirements-job.txt \
  && /opt/venv/bin/pip uninstall -y pip

FROM public.ecr.aws/amazonlinux/amazonlinux:2023-minimal@sha256:115cd96018a95d1e173735e9f947986b0fe2bd6015e4e3f6e9dea9130f303c65
RUN microdnf install -y python3.12 && microdnf clean all \
  && echo 'app:x:10001:10001::/tmp:/sbin/nologin' >> /etc/passwd && echo 'app:x:10001:' >> /etc/group
ENV PATH=/opt/venv/bin:$PATH PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY --from=build /opt/venv /opt/venv
# 기기 모델과 같은 전처리·모델 정의를 그대로 씁니다(복사본을 만들지 않음, #774)
COPY ml/fall-pose-training/scripts ./scripts
COPY ml/fall-pose-training/mlops ./mlops
COPY ml/fall-pose-training/reports ./reports
# 기준값(shadow.record_threshold 등). api·worker 와 같은 파일을 이미지에 넣음. 바뀌면 changed-services.sh 가 ml 도 다시 빌드
COPY config/detection.yaml ./config/detection.yaml
USER 10001
