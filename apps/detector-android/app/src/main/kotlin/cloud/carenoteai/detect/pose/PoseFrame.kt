package cloud.carenoteai.detect.pose

import com.google.mediapipe.tasks.components.containers.NormalizedLandmark

/**
 * 정규화 좌표(0~1, 회전을 맞춘 영상 기준)의 관절 하나. [confidence]는 MediaPipe의 visibility(0~1)입니다.
 * [z]는 MediaPipe 값 그대로라 0~1 범위가 아니고 음수일 수 있습니다. 사건 클립에만 싣고, 규칙 판정과 실시간 좌표는 쓰지 않습니다(#817).
 */
data class Landmark(val x: Float, val y: Float, val z: Float, val confidence: Float)

/** MediaPipe 관절을 앱의 관절로 옮깁니다. 신뢰도가 비어 있으면 0입니다. */
fun NormalizedLandmark.toLandmark(): Landmark = Landmark(x = x(), y = y(), z = z(), confidence = visibility().orElse(0f))

/**
 * 한 프레임의 자세 추정 결과. 사람이 없으면 [landmarks]가 비어 있습니다.
 * [imageWidth]·[imageHeight]는 회전을 맞춘 뒤의 영상 크기입니다(화면에 겹칠 때 씁니다).
 */
data class PoseFrame(
    val landmarks: List<Landmark>,
    val imageWidth: Int,
    val imageHeight: Int,
    val timestampMs: Long,
)
