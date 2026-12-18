# ml 이미지(ECR ai-care/ml): MLflow 서버와 MLOps k8s Job 공용(#774). 빌드 컨텍스트는 저장소 루트입니다(build.yml).
# 명령은 매니페스트가 정합니다(MLflow 서버: mlflow server ..., Job: python -m ...).
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY ml/fall-pose-training/requirements-job.txt .
RUN pip install -r requirements-job.txt
# 기기 모델과 같은 전처리·모델 정의를 그대로 씁니다(복사본을 만들지 않음, #774)
COPY ml/fall-pose-training/scripts ./scripts
COPY ml/fall-pose-training/mlops ./mlops
COPY ml/fall-pose-training/reports ./reports
# 기준값(shadow.record_threshold 등). api·worker 와 같은 파일을 이미지에 넣음. 바뀌면 changed-services.sh 가 ml 도 다시 빌드
COPY config/detection.yaml ./config/detection.yaml
RUN useradd --uid 10001 --no-create-home app
USER 10001
