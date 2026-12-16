"""MLflow 의 fall-filter@champion 을 감지 앱 섀도 모델로 내보냅니다(#774·#634, MLOps 흐름 7단계).

1. @champion 버전의 원본 파일(device/<sha256>.onnx)을 받아 SHA-256 이 버전 태그 model_sha256 과 같은지 확인
2. 비공개 APK 버킷 models/fall-shadow/<sha256>.onnx 에 없으면 올림(있으면 건너뜀). 이전 파일은 지우지 않음(해시만 되돌리면 롤백)
3. config/detection.yaml 의 shadow.model_sha256 을 그 해시로 바꿈. PR·병합은 사람이 함(병합되면 감지 앱이 새 파일을 받음)

사용(노트북, kubectl port-forward -n ml svc/mlflow 5000:5000, AWS 로그인):
  MLFLOW_TRACKING_URI=http://localhost:5000 python ml/fall-pose-training/mlops/deploy_champion.py \
    --bucket <APK 버킷> --config config/detection.yaml [--dry-run]
ponytail: 노트북 실행. 재학습 루프에서 k8s Job 으로 옮길 때 APK 버킷 models/fall-shadow/ 쓰기 IAM 역할을 따로 만듦
"""
import argparse
import hashlib
import re
import tempfile
from pathlib import Path

import boto3
from botocore.exceptions import ClientError
from mlflow import MlflowClient

MODEL_NAME = "fall-filter"
ALIAS = "champion"
PREFIX = "models/fall-shadow/"
SHA_LINE = re.compile(r"^(\s*model_sha256:\s*)([0-9a-f]{64}|null)(\s.*)?$", re.M)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--bucket", required=True)
    p.add_argument("--config", required=True, type=Path)
    p.add_argument("--dry-run", action="store_true", help="올리지도 고치지도 않고 할 일만 출력")
    a = p.parse_args()

    client = MlflowClient()
    mv = client.get_model_version_by_alias(MODEL_NAME, ALIAS)
    sha = mv.tags["model_sha256"]
    with tempfile.TemporaryDirectory() as d:
        path = Path(client.download_artifacts(mv.run_id, f"device/{sha}.onnx", d))
        data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != sha:
        raise SystemExit(f"v{mv.version} 원본 파일 해시가 태그 model_sha256 과 다름")
    print(f"@{ALIAS} = {MODEL_NAME} v{mv.version}, sha256 {sha}, {len(data)} bytes")

    key = f"{PREFIX}{sha}.onnx"
    s3 = boto3.client("s3")
    try:
        s3.head_object(Bucket=a.bucket, Key=key)
        print(f"S3 에 이미 있음: {key}")
    except ClientError as e:
        if e.response["Error"]["Code"] not in ("404", "NoSuchKey", "NotFound"):
            raise
        if a.dry_run:
            print(f"[dry-run] 올릴 것: {key}")
        else:
            s3.put_object(Bucket=a.bucket, Key=key, Body=data, ContentType="application/octet-stream")
            print(f"올림: {key}")

    text = a.config.read_text(encoding="utf-8")
    m = SHA_LINE.search(text)
    if not m:
        raise SystemExit(f"{a.config} 에서 shadow.model_sha256 줄을 찾지 못함")
    if m.group(2) == sha:
        print("config 이미 같은 해시")
        return
    print(f"config shadow.model_sha256: {m.group(2)[:12]} → {sha[:12]}")
    if not a.dry_run:
        a.config.write_text(SHA_LINE.sub(lambda x: x.group(1) + sha + (x.group(3) or ""), text, count=1), encoding="utf-8")


if __name__ == "__main__":
    main()
