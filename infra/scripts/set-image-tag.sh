#!/usr/bin/env bash
# ai-care-deploy 에서 이미지 태그를 바꿉니다(SPEC-ci 2-2, build.yml 의 deploy job).
# 사용: infra/scripts/set-image-tag.sh <ai-care-deploy 폴더> <서비스> <태그>
# manifests/*/base/kustomization.yaml 중 images 에 그 서비스가 있는 파일만 바꿉니다. 없으면 건너뜀(아직 배포하지 않은 서비스).
# worker 이미지는 worker-emergency(나중에 worker-regular)처럼 여러 앱이 같이 씀.
set -euo pipefail
dir=$1 svc=$2 tag=$3
[[ "$tag" =~ ^[0-9a-f]{12}$ ]] || { echo "태그 형식이 아님: $tag" >&2; exit 1; }
shopt -s nullglob
for f in "$dir"/manifests/*/base/kustomization.yaml; do
  grep -qx "  - name: $svc" "$f" || continue
  # images 항목 형식(- name / newName / newTag)을 그대로 따름: 그 name 다음 첫 newTag 만 바꿈
  # 따옴표로 감쌈: 2007214303e7 처럼 숫자+e 하나인 SHA 는 YAML 이 지수 숫자로 읽어 kustomize 가 실패함(12/9)
  sed -i.bak "/^  - name: $svc\$/,/newTag:/ s/^\(    newTag: \).*/\1\"$tag\"/" "$f" && rm -f "$f.bak"
  echo "${f#"$dir"/}"
done
