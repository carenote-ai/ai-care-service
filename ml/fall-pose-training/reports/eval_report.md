# AI Hub 71641 Real-Time Edge Fall Detection Model Comparison Report

- **Dataset**: AI Hub `71641` (낙상사고 위험동작 영상-센서 쌍 데이터)
- **Matched Clips**: Training `18,128` clips | Validation `2,272` clips (MediaPipe `pose_landmarker_full`, 600 frames/clip)
- **Edge Input Spec**: 3.0s Sliding Window @ 30 FPS (`90 frames × 110 physics/pose features`), FPS-jitter & smartphone-noise augmented
- **Selected Best Model**: **`depthwise_mstcn`** (Window F1 `0.9787`, Real-Time Clip F1 `0.9846`, Optimal Threshold `0.79`)

## 3-Model Head-to-Head Comparison (Validation Set)

| Model | Params | Win F1 | Win Prec | Win Rec | Win FPR | ROC-AUC | Clip F1 (2-hit) | Clip Rec | Clip FPR | 4-Class Acc | FP32 Size | INT8 Size | 1-Core CPU (FP32 / INT8) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **depthwise_mstcn** | 92,453 | 0.9787 | 0.9863 | 0.9712 | 0.0070 | 0.9985 | 0.9846 | 0.9748 | 0.0158 | 0.9569 | 369 KB | 164 KB | 0.19 ms / 0.09 ms |
| **light_cnn_gru** | 133,226 | 0.9780 | 0.9783 | 0.9777 | 0.0113 | 0.9982 | 0.9835 | 0.9806 | 0.0405 | 0.9589 | 527 KB | 530 KB | 0.26 ms / 0.26 ms |
| **tiny_transformer** | 143,878 | 0.9767 | 0.9811 | 0.9724 | 0.0098 | 0.9973 | 0.9817 | 0.9777 | 0.0423 | 0.9567 | 608 KB | 352 KB | 0.32 ms / 0.28 ms |

## Output Files
- `best_fall_model.pt` / `best_fall_model_fp32.onnx` / `best_fall_model_int8.onnx` — Best overall model
- `depthwise_mstcn.*` — Pure 1D-CNN (highest mobile/TFLite/CoreML acceleration compatibility)
- `tiny_transformer.*` — Lightweight Temporal Transformer (Conv stem + 3 encoder layers)
- `light_cnn_gru.*` — Lightweight 1D-CNN + 2-layer GRU
- `eval_results.json` — Raw structured benchmark JSON
