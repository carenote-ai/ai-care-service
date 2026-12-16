# AI Hub 71641 경량 낙상 감지 모델 학습·추론 코드

AI Hub `71641`(**낙상사고 위험동작 영상-센서 쌍 데이터**, 20,400개 4K 60fps 영상)에서 MediaPipe Pose 33개 관절 정규화 좌표를 추출하고, 스마트폰·소형 엣지 디바이스(CPU 전용)용 초경량 실시간 낙상 감지 모델 3종을 학습·평가·ONNX 변환하는 파이프라인입니다.

> **모델·데이터 보관 안내**
> 학습된 모델 파일(`.pt`, `.onnx`, `.task`)과 키포인트 데이터(`aihub_71641_pose_full.tar.gz`, `pose_npy/`, `TL.zip`/`VL.zip`)는 용량 및 AI Hub 데이터 라이선스 준수를 위해 본 Git 저장소에 포함하지 않고 팀 Google Drive에 별도 보관합니다.

---

## 폴더 구성

```text
ml/fall-pose-training/
├─ README.md
├─ requirements.txt
├─ .gitignore
├─ scripts/
│  ├─ extract_pose.py          # MediaPipe 포즈 33관절 키포인트 병렬 추출 (.mp4 -> .npy)
│  ├─ pose_features.py         # 학습·추론 공유 피처 추출 (17 core 관절 정규화 + 속도 + 전역 물리 피처 = 110차원)
│  ├─ edge_models.py           # 경량 모델 3종 PyTorch 정의 (depthwise_mstcn, light_cnn_gru, tiny_transformer)
│  ├─ train_edge_models.py     # 슬라이딩 윈도우 학습(--target-fps 지원), 임계값 튜닝, FP32/INT8 ONNX 변환
│  ├─ run_fps_experiment.py    # 30/15/10/5 fps 재학습 + 30fps 모델 보간 비교 + 연기자 겹침 검증
│  ├─ fall_state_machine.py    # 낙상 후 앉음/누움 유지 대응 상태 머신 (NORMAL -> FALL_ALERT -> EMERGENCY)
│  ├─ realtime_inference.py    # 웹캠/MP4 CPU 실시간 낙상 감지 실행
│  └─ demo_visualizer.py       # 4클래스 데모 영상 렌더링 및 요약 JSON 생성
└─ reports/
   ├─ eval_report.md           # 3종 모델(30fps) 정량 비교 리포트
   ├─ eval_results.json        # 3종 모델 평가 수치 원본 JSON
   ├─ rule_measure.md          # 감지 앱 규칙 판정의 낙상 후보 측정 (#539)
   ├─ fps_experiment.md        # 30/15/10/5 fps 실험 및 연기자 겹침 검증 리포트
   └─ fps_experiment_results.json
```

---

## 주요 평가 결과 요약

자세한 분석은 [reports/eval_report.md](reports/eval_report.md)와 [reports/fps_experiment.md](reports/fps_experiment.md)를 참고하세요.

### 1) 3종 모델 비교 (30fps · 3초 윈도우 · Validation 2,272클립)

| 모델 | 파라미터 | Win F1 | ROC-AUC | 실시간 Clip F1 (2연속) | Clip 오탐률 | ONNX 크기 (FP32 / INT8) | 단일 CPU 속도 (FP32 / INT8) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`depthwise_mstcn`** (선정) | 92,453 | **0.9787** | **0.9985** | **0.9846** | **1.58%** | **369 KB / 164 KB** | **0.19 ms / 0.09 ms** |
| `light_cnn_gru` | 133,226 | 0.9780 | 0.9982 | 0.9835 | 4.05% | 527 KB / 530 KB | 0.26 ms / 0.26 ms |
| `tiny_transformer` | 143,878 | 0.9767 | 0.9973 | 0.9817 | 4.23% | 608 KB / 352 KB | 0.32 ms / 0.28 ms |

### 2) FPS별 `depthwise_mstcn` 재학습 비교 (25 epoch, 동일 조건)

| Target FPS | 입력 프레임(3초) | Clip F1 | Clip 재현율 | 놓친 낙상 (FN / 1,704) | 오탐 (FP / 568) | INT8 CPU 속도 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `30 fps` | 90 | **0.9871** | **98.88%** | **19** | 25 | 0.08 ms |
| `15 fps` | 45 | 0.9852 | 97.77% | 38 | 12 | 0.06 ms |
| `10 fps` | 30 | 0.9842 | 97.18% | 48 | **5** | 0.05 ms |
| `5 fps` | 15 | 0.9835 | 97.65% | 40 | 16 | **0.04 ms** |

---

## 실행 방법

### 1. 환경 설치

```bash
cd ml/fall-pose-training
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### 2. Google Drive 모델·데이터 배치

Google Drive에서 받은 파일들을 이 폴더(`ml/fall-pose-training/`) 아래에 다음과 같이 배치합니다(`.gitignore`로 Git 추적에서 자동 제외됩니다).

```text
ml/fall-pose-training/
├─ models/
│  ├─ best_fall_model_fp32.onnx
│  ├─ best_fall_model_int8.onnx
│  ├─ pose_landmarker_full.task
│  └─ pose_landmarker_lite.task
└─ pose_npy/                  # aihub_71641_pose_full.tar.gz 압축 해제 결과
   ├─ Training/               # 18,128 .npy (600, 33, 4) float32
   ├─ Validation/             # 2,272 .npy
   └─ labels/                 # TL.zip, VL.zip
```

### 3. 실시간 추론 (CPU 전용)

```bash
# 웹캠 실시간 감지 (INT8 164KB 모델 + MediaPipe Lite)
python scripts/realtime_inference.py \
  --source 0 \
  --onnx models/best_fall_model_int8.onnx \
  --pose-model models/pose_landmarker_lite.task \
  --threshold 0.79 \
  --consecutive 2

# 영상 파일 테스트 (FP32 369KB 모델 + MediaPipe Full)
python scripts/realtime_inference.py \
  --source sample.mp4 \
  --onnx models/best_fall_model_fp32.onnx \
  --pose-model models/pose_landmarker_full.task \
  --threshold 0.79
```

### 4. 재학습 및 FPS 실험

```bash
# 3종 모델 전체 재학습 (예: 15fps 기준)
python scripts/train_edge_models.py \
  --train-npy pose_npy/Training \
  --val-npy pose_npy/Validation \
  --train-label pose_npy/labels/TL.zip \
  --val-label pose_npy/labels/VL.zip \
  --target-fps 15 \
  --out-dir models_retrained

# 30/15/10/5 fps 비교 실험 전체 재현
python scripts/run_fps_experiment.py --root . --epochs 25 --device auto
```
