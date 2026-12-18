# 검증용 영상 분석(AD-090)의 자세 모델 파일

`AD-090`은 브라우저가 MediaPipe Pose Landmarker로 영상에서 관절 좌표를 뽑습니다(이슈 #195).
실행 파일(wasm)은 `@mediapipe/tasks-vision` 패키지에서 빌드 때 `/mediapipe/wasm/`으로 들어갑니다(`vite.config.ts`).

자세 모델 파일은 저장소에 올리지 않습니다(`.gitignore`). 아래 이름으로 이 폴더에 사람이 받아 둡니다.

- 파일 이름: `pose_landmarker_full.task` (감지 앱이 쓰는 자세 모델과 같은 `full`. 03 F-DET-03 "자세 모델")
- 위치: `apps/admin-web/public/mediapipe/pose_landmarker_full.task`
- 받는 곳: MediaPipe 공식 모델 안내(Pose Landmarker)에서 `full` 모델. 감지 앱 빌드가 받는 파일과 같은 것을 쓰면 판정이 같게 나옵니다.

이 파일이 없으면 `AD-090`은 영상을 분석하지 못하고 "분석하지 못했습니다"로 끝납니다. 운영 배포에는 이 파일을 웹 묶음에 넣는 단계가 필요합니다(인프라).
