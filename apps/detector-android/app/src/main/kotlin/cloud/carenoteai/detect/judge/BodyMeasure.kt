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

/** 왼쪽·오른쪽 관절 가운데 어느 점을 쓸지. 가운데 점은 둘 다 보일 때만 있습니다. */
enum class SideRef { CENTER, LEFT, RIGHT }

/** 좌우 한 쌍의 관절. 신뢰도가 기준보다 낮은 쪽은 null입니다. */
data class SidePair(val left: Point?, val right: Point?) {
    val isSeen: Boolean get() = left != null || right != null

    fun at(ref: SideRef): Point? = when (ref) {
        SideRef.LEFT -> left
        SideRef.RIGHT -> right
        SideRef.CENTER -> if (left != null && right != null) Point((left.x + right.x) / 2, (left.y + right.y) / 2) else null // 숫자 허용: 두 관절의 가운데
    }

    /**
     * [from]에서 움직인 만큼. 두 때에 **모두 보이는 같은 점**끼리만 견줍니다.
     * 가운데 점과 한쪽 점을 견주면 가만히 있어도 어깨·엉덩이 너비의 절반만큼 움직인 것이 되기 때문입니다. 같은 점이 없으면 null입니다.
     */
    fun shiftFrom(from: SidePair): Point? = SideRef.entries.firstNotNullOfOrNull { ref ->
        val a = from.at(ref)
        val b = at(ref)
        if (a != null && b != null) Point(b.x - a.x, b.y - a.y) else null
    }

    /** 보이는 점 하나(가운데 → 왼쪽 → 오른쪽). 적어도 한쪽은 보이는 관절에만 씁니다. */
    fun anyPoint(): Point = requireNotNull(SideRef.entries.firstNotNullOfOrNull { at(it) }) { "보이는 쪽이 없습니다." }

    /** 아직 모르는 쪽만 [other]에서 채웁니다. */
    fun fillFrom(other: SidePair): SidePair = SidePair(left ?: other.left, right ?: other.right)
}

/** 두 관절(예: 어깨와 엉덩이)을 이을 때의 차례: 가운데끼리 → 같은 쪽끼리 → 같은 쪽이 없을 때만 엇갈린 쪽. 엇갈리면 각도가 틀어지므로 맨 뒤입니다. */
private val LINKS = listOf(
    SideRef.CENTER to SideRef.CENTER,
    SideRef.LEFT to SideRef.LEFT,
    SideRef.RIGHT to SideRef.RIGHT,
    SideRef.LEFT to SideRef.RIGHT,
    SideRef.RIGHT to SideRef.LEFT,
)

private fun link(a: SidePair, b: SidePair, refs: Pair<SideRef, SideRef>): Pair<Point, Point>? {
    val from = a.at(refs.first) ?: return null
    val to = b.at(refs.second) ?: return null
    return from to to
}

private fun link(a: SidePair, b: SidePair): Pair<Point, Point>? = LINKS.firstNotNullOfOrNull { link(a, b, it) }

/** 몸통(엉덩이 → 어깨)이 수직에서 기운 각도. 곧게 서면 0, 누우면 90, 거꾸로면 180 */
private fun torsoDegOf(shoulder: Point, hip: Point): Double = Math.toDegrees(atan2(abs(shoulder.x - hip.x), hip.y - shoulder.y))

/** 한 프레임에서 잰 몸의 위치와 크기. 판정은 모두 이 값으로만 합니다. 어깨와 엉덩이는 각각 적어도 한쪽이 보입니다. */
data class BodyMeasure(
    val shoulder: SidePair,
    val hip: SidePair,
    val knee: SidePair,
    val ankle: SidePair,
    val boxWidth: Double,
    val boxHeight: Double,
) {
    private val torso: Pair<Point, Point> = requireNotNull(link(shoulder, hip)) { "어깨와 엉덩이가 각각 한쪽은 보여야 합니다." }
    val torsoDeg: Double = torsoDegOf(torso.first, torso.second)
    val torsoLength: Double get() = torso.first.distanceTo(torso.second)

    /** 어깨~발목 거리. 발목이 둘 다 안 보이면 null */
    val shoulderToAnkle: Double? get() = link(shoulder, ankle)?.let { (a, b) -> a.distanceTo(b) }

    /** 허벅지의 세로 길이 ÷ 허벅지 길이. 무릎이 둘 다 안 보이면 null */
    val thighVerticalRatio: Double?
        get() = link(hip, knee)?.let { (a, b) -> a.distanceTo(b).takeIf { it > 0 }?.let { (b.y - a.y) / it } }

    val position: BodyPosition get() = BodyPosition(shoulder, hip)
    val isLandscape: Boolean get() = boxWidth > boxHeight
    val isPortrait: Boolean get() = boxHeight > boxWidth

    /** [from]에서 바뀐 몸통 각도. 두 프레임에 모두 보이는 같은 점끼리 재고, 같은 점이 없으면 null입니다. */
    fun torsoDegChangeFrom(from: BodyMeasure): Double? = LINKS.firstNotNullOfOrNull { refs ->
        val a = link(from.shoulder, from.hip, refs)
        val b = link(shoulder, hip, refs)
        if (a != null && b != null) torsoDegOf(b.first, b.second) - torsoDegOf(a.first, a.second) else null
    }

    companion object {
        /** 사람이 없거나, 어깨가 둘 다 또는 엉덩이가 둘 다 신뢰도 [minConfidence]보다 낮으면 null(`UNKNOWN`)입니다(사용자 결정 12/13). */
        fun of(frame: PoseFrame, minConfidence: Double): BodyMeasure? {
            if (frame.landmarks.size != PoseJoint.entries.size || frame.imageWidth <= 0 || frame.imageHeight <= 0) {
                return null
            }
            val aspect = frame.imageWidth.toDouble() / frame.imageHeight
            fun point(joint: PoseJoint) = frame.landmarks[joint.ordinal].let { Point(it.x * aspect, it.y.toDouble()) }
            fun seen(joint: PoseJoint) = if (frame.landmarks[joint.ordinal].confidence >= minConfidence) point(joint) else null

            val shoulder = SidePair(seen(PoseJoint.LEFT_SHOULDER), seen(PoseJoint.RIGHT_SHOULDER))
            val hip = SidePair(seen(PoseJoint.LEFT_HIP), seen(PoseJoint.RIGHT_HIP))
            if (!shoulder.isSeen || !hip.isSeen) {
                return null
            }
            val points = PoseJoint.entries.map(::point)
            return BodyMeasure(
                shoulder = shoulder,
                hip = hip,
                knee = SidePair(seen(PoseJoint.LEFT_KNEE), seen(PoseJoint.RIGHT_KNEE)),
                ankle = SidePair(seen(PoseJoint.LEFT_ANKLE), seen(PoseJoint.RIGHT_ANKLE)),
                boxWidth = points.maxOf { it.x } - points.minOf { it.x },
                boxHeight = points.maxOf { it.y } - points.minOf { it.y },
            )
        }
    }
}

/** 어깨와 엉덩이의 위치 */
data class BodyPosition(val shoulder: SidePair, val hip: SidePair) {
    /**
     * 이동량(03 F-DET-01 계산 기준): 어깨와 엉덩이가 [from]에서 움직인 거리의 평균 ÷ 신체 길이.
     * 어깨나 엉덩이 한쪽만 견줄 수 있으면 그것만 쓰고, 둘 다 견줄 같은 점이 없으면 null입니다.
     */
    fun movementFrom(from: BodyPosition, bodyLength: Double): Double? =
        listOfNotNull(shoulder.shiftFrom(from.shoulder), hip.shiftFrom(from.hip))
            .map { hypot(it.x, it.y) / bodyLength }
            .takeIf { it.isNotEmpty() }
            ?.average()

    fun fillFrom(other: BodyPosition): BodyPosition = BodyPosition(shoulder.fillFrom(other.shoulder), hip.fillFrom(other.hip))
}
