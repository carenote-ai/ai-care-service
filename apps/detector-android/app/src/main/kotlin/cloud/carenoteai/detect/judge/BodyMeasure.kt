package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.pose.PoseFrame
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.hypot

/** 자세 이름. contracts의 `Posture`와 같습니다. */
enum class Posture { STANDING, SITTING, LYING, UNKNOWN }

/**
 * MediaPipe Pose 관절 33개의 순서. contracts `skeleton.ts`의 `POSE_LANDMARKS`와 같고(PoseJointTest가 대조), `ordinal`이 좌표 배열의 자리입니다.
 */
enum class PoseJoint {
    NOSE,
    LEFT_EYE_INNER,
    LEFT_EYE,
    LEFT_EYE_OUTER,
    RIGHT_EYE_INNER,
    RIGHT_EYE,
    RIGHT_EYE_OUTER,
    LEFT_EAR,
    RIGHT_EAR,
    MOUTH_LEFT,
    MOUTH_RIGHT,
    LEFT_SHOULDER,
    RIGHT_SHOULDER,
    LEFT_ELBOW,
    RIGHT_ELBOW,
    LEFT_WRIST,
    RIGHT_WRIST,
    LEFT_PINKY,
    RIGHT_PINKY,
    LEFT_INDEX,
    RIGHT_INDEX,
    LEFT_THUMB,
    RIGHT_THUMB,
    LEFT_HIP,
    RIGHT_HIP,
    LEFT_KNEE,
    RIGHT_KNEE,
    LEFT_ANKLE,
    RIGHT_ANKLE,
    LEFT_HEEL,
    RIGHT_HEEL,
    LEFT_FOOT_INDEX,
    RIGHT_FOOT_INDEX,
}

/** 영상 세로 길이를 1로 본 좌표. 가로도 같은 단위라 각도와 길이가 화면 비율에 따라 달라지지 않습니다(사용자 결정 12/13). */
data class Point(val x: Double, val y: Double) {
    fun distanceTo(other: Point): Double = hypot(x - other.x, y - other.y)
}

/** 한 프레임에서 잰 몸의 위치와 크기. 판정은 모두 이 값으로만 합니다. */
data class BodyMeasure(
    val shoulder: Point,
    val hip: Point,
    val knee: Point,
    /** 발목의 신뢰도가 낮으면 null. 신체 길이를 잴 때만 씁니다. */
    val ankle: Point?,
    val boxWidth: Double,
    val boxHeight: Double,
) {
    /** 몸통(엉덩이 중심 → 어깨 중심)이 수직에서 기운 각도. 곧게 서면 0, 누우면 90, 거꾸로면 180 */
    val torsoDeg: Double = Math.toDegrees(atan2(abs(shoulder.x - hip.x), hip.y - shoulder.y))
    val torsoLength: Double = shoulder.distanceTo(hip)
    val isLandscape: Boolean get() = boxWidth > boxHeight
    val isPortrait: Boolean get() = boxHeight > boxWidth

    companion object {
        /** 사람이 없거나 어깨·엉덩이 네 관절 가운데 하나라도 신뢰도가 [minConfidence]보다 낮으면 null(`UNKNOWN`)입니다. */
        fun of(frame: PoseFrame, minConfidence: Double): BodyMeasure? {
            if (frame.landmarks.size != PoseJoint.entries.size || frame.imageWidth <= 0 || frame.imageHeight <= 0) {
                return null
            }
            val aspect = frame.imageWidth.toDouble() / frame.imageHeight
            fun point(joint: PoseJoint) = frame.landmarks[joint.ordinal].let { Point(it.x * aspect, it.y.toDouble()) }
            fun center(left: PoseJoint, right: PoseJoint): Point {
                val (a, b) = point(left) to point(right)
                return Point((a.x + b.x) / 2, (a.y + b.y) / 2) // 숫자 허용: 두 관절의 가운데
            }
            fun isSeen(vararg joints: PoseJoint) = joints.all { frame.landmarks[it.ordinal].confidence >= minConfidence }

            if (!isSeen(PoseJoint.LEFT_SHOULDER, PoseJoint.RIGHT_SHOULDER, PoseJoint.LEFT_HIP, PoseJoint.RIGHT_HIP)) {
                return null
            }
            val points = PoseJoint.entries.map(::point)
            return BodyMeasure(
                shoulder = center(PoseJoint.LEFT_SHOULDER, PoseJoint.RIGHT_SHOULDER),
                hip = center(PoseJoint.LEFT_HIP, PoseJoint.RIGHT_HIP),
                knee = center(PoseJoint.LEFT_KNEE, PoseJoint.RIGHT_KNEE),
                ankle = if (isSeen(PoseJoint.LEFT_ANKLE, PoseJoint.RIGHT_ANKLE)) center(PoseJoint.LEFT_ANKLE, PoseJoint.RIGHT_ANKLE) else null,
                boxWidth = points.maxOf { it.x } - points.minOf { it.x },
                boxHeight = points.maxOf { it.y } - points.minOf { it.y },
            )
        }
    }
}

/** 이동량(03 F-DET-01 계산 기준): 어깨 중심과 엉덩이 중심이 움직인 거리의 평균 ÷ 신체 길이 */
internal fun movement(fromShoulder: Point, fromHip: Point, toShoulder: Point, toHip: Point, bodyLength: Double): Double =
    (fromShoulder.distanceTo(toShoulder) + fromHip.distanceTo(toHip)) / 2 / bodyLength // 숫자 허용: 두 거리의 평균
