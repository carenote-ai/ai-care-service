package cloud.carenoteai.detect.service

import androidx.camera.core.CameraSelector

/**
 * 감지에 쓰는 카메라. 화면을 보면서 시험할 수 있게 전면 카메라를 씁니다(12/23 사용자 결정).
 * 설치 확인(`DT-030`)에서 맞춘 구도·바닥 기준선이 감지에도 맞아야 하므로 두 곳이 이 값을 함께 씁니다. 등록 QR(`DT-020`)은 후면 카메라로 찍습니다.
 * 판정·전송 좌표와 송출 영상은 좌우를 뒤집지 않습니다. 화면에 그릴 때만 거울처럼 뒤집습니다.
 */
val DETECTION_CAMERA: CameraSelector = CameraSelector.DEFAULT_FRONT_CAMERA
