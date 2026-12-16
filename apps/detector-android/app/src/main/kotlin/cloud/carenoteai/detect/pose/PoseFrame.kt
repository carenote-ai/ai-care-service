package cloud.carenoteai.detect.pose

/** 정규화 좌표(0~1, 회전을 맞춘 영상 기준)의 관절 하나. [confidence]는 MediaPipe의 visibility(0~1)입니다. */
data class Landmark(val x: Float, val y: Float, val confidence: Float)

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
