package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.config.DetectionRules
import cloud.carenoteai.detect.pose.Landmark
import cloud.carenoteai.detect.pose.PoseFrame
import kotlin.math.cos
import kotlin.math.sin

/** 합성 관절의 z. 규칙 판정은 쓰지 않고, 클립에 음수 z가 그대로 실리는지 견본(`fall-detected-payload.json`)으로 봅니다(#817). */
const val SYNTHETIC_Z = -0.25f

/** 시험에서만 쓰는 설정값. 설정 파일이 바뀌어도 시험의 뜻이 바뀌지 않게 따로 둡니다. */
val TEST_RULES = DetectionRules(
    lyingTorsoDeg = 60.0,
    stillMoveRatio = 0.05,
    standingTorsoDeg = 30.0,
    standingThighRatio = 0.7,
    voteWindowSec = 0.5,
    minLandmarkConfidence = 0.5,
    scoreThreshold = 70.0,
    clipBeforeSec = 10.0,
    hipDropWindowSec = 0.5,
    hipDropRatio = 0.3,
    torsoChangeDeg = 60.0,
    torsoChangeWindowSec = 1.0,
    stillAfterLyingSec = 30.0,
    weightHipDrop = 30.0,
    weightTorsoChange = 25.0,
    weightBoxFlip = 12.0,
    weightStill = 15.0,
    timeContextWeight = 10.0,
    stillConfirmSec = 30.0,
    recoveryHoldSec = 5.0,
    requireLying = true,
)

/**
 * 직접 만든 막대 인형(합성 좌표). 실제 사람의 좌표가 아닙니다. 단위는 영상 세로 길이 1입니다.
 * 어깨~발목은 0.5이고 몸통 0.2, 허벅지 0.15, 종아리 0.15입니다.
 */
data class Doll(
    val hipX: Double,
    val hipY: Double,
    /** 수직에서 기운 각도. 0이면 곧게 섬, 90이면 오른쪽으로 누움 */
    val torsoDeg: Double,
    /** 허벅지가 아래쪽에서 벌어진 각도. 0이면 곧게 내려감, 90이면 옆으로 뻗음 */
    val thighDeg: Double,
    val shinDeg: Double,
) {
    fun mix(to: Doll, ratio: Double): Doll {
        fun lerp(a: Double, b: Double) = a + (b - a) * ratio
        return Doll(lerp(hipX, to.hipX), lerp(hipY, to.hipY), lerp(torsoDeg, to.torsoDeg), lerp(thighDeg, to.thighDeg), lerp(shinDeg, to.shinDeg))
    }

    fun landmarks(aspect: Double, confidence: (PoseJoint) -> Float = { 0.95f }): List<Landmark> {
        fun up(from: Point, length: Double, deg: Double) =
            Point(from.x + length * sin(Math.toRadians(deg)), from.y - length * cos(Math.toRadians(deg)))
        fun down(from: Point, length: Double, deg: Double) =
            Point(from.x - length * sin(Math.toRadians(deg)), from.y + length * cos(Math.toRadians(deg)))
        val hip = Point(hipX, hipY)
        val shoulder = up(hip, 0.2, torsoDeg)
        val head = up(shoulder, 0.08, torsoDeg)
        val knee = down(hip, 0.15, thighDeg)
        val ankle = down(knee, 0.15, shinDeg)
        val arm = down(shoulder, 0.15, torsoDeg)
        return PoseJoint.entries.map { joint ->
            val center = when (joint) {
                PoseJoint.LEFT_SHOULDER, PoseJoint.RIGHT_SHOULDER -> shoulder
                PoseJoint.LEFT_HIP, PoseJoint.RIGHT_HIP -> hip
                PoseJoint.LEFT_KNEE, PoseJoint.RIGHT_KNEE -> knee
                PoseJoint.LEFT_ANKLE, PoseJoint.RIGHT_ANKLE, PoseJoint.LEFT_HEEL, PoseJoint.RIGHT_HEEL,
                PoseJoint.LEFT_FOOT_INDEX, PoseJoint.RIGHT_FOOT_INDEX,
                -> ankle
                else -> if (joint.ordinal <= PoseJoint.MOUTH_RIGHT.ordinal) head else arm
            }
            // 왼쪽·오른쪽 관절은 가운데에서 조금씩 벌립니다.
            val side = if (joint == PoseJoint.NOSE) 0.0 else if (joint.name.contains("LEFT")) 0.03 else -0.03
            Landmark(((center.x + side) / aspect).toFloat(), center.y.toFloat(), SYNTHETIC_Z, confidence(joint))
        }
    }

    companion object {
        val STANDING = Doll(hipX = 0.7, hipY = 0.5, torsoDeg = 3.0, thighDeg = 0.0, shinDeg = 0.0)
        val CHAIR = Doll(hipX = 0.7, hipY = 0.62, torsoDeg = 10.0, thighDeg = 80.0, shinDeg = 0.0)
        val FLOOR = Doll(hipX = 0.8, hipY = 0.78, torsoDeg = 88.0, thighDeg = 90.0, shinDeg = 90.0)
        val BED = Doll(hipX = 0.7, hipY = 0.62, torsoDeg = 88.0, thighDeg = 90.0, shinDeg = 90.0)
        val BENT = Doll(hipX = 0.7, hipY = 0.52, torsoDeg = 130.0, thighDeg = 0.0, shinDeg = 0.0)

        /** 쪼그려 앉아 바닥의 물건을 줍는 자세. 엉덩이도 내려가고 몸통도 크게 기웁니다. */
        val SQUAT = Doll(hipX = 0.7, hipY = 0.7, torsoDeg = 75.0, thighDeg = 95.0, shinDeg = -20.0)
    }
}

/** 시각을 정해 좌표 묶음을 만듭니다. */
class SceneBuilder(private val fps: Double, private val width: Int = 1280, private val height: Int = 720, startMs: Long = 1_000_000) {
    val frames = mutableListOf<PoseFrame>()
    private var nowMs = startMs.toDouble()
    private var doll = Doll.STANDING
    private val aspect = width.toDouble() / height

    private fun emit(landmarks: List<Landmark>) {
        frames += PoseFrame(landmarks, width, height, Math.round(nowMs))
        nowMs += 1000 / fps
    }

    private fun times(sec: Double) = maxOf(1, Math.round(sec * fps).toInt())

    /** 그 자세로 [sec]초. [jitter]는 좌표의 작은 떨림(영상 세로 길이 대비)입니다. */
    fun hold(to: Doll, sec: Double, jitter: Double = 0.002, confidence: (PoseJoint) -> Float = { 0.95f }) {
        doll = to
        repeat(times(sec)) { i ->
            emit(to.copy(hipX = to.hipX + jitter * sin(i * 1.7), hipY = to.hipY + jitter * cos(i * 2.3)).landmarks(aspect, confidence))
        }
    }

    /** [sec]초 동안 고르게 바뀜 */
    fun move(to: Doll, sec: Double, confidence: (PoseJoint) -> Float = { 0.95f }) {
        val from = doll
        val n = times(sec)
        repeat(n) { i -> emit(from.mix(to, (i + 1.0) / n).landmarks(aspect, confidence)) }
        doll = to
    }

    fun nobody(sec: Double) = repeat(times(sec)) { emit(emptyList()) }

    /** 프레임이 아예 오지 않음 */
    fun gap(sec: Double) {
        nowMs += sec * 1000
    }
}

fun scene(fps: Double = 15.0, build: SceneBuilder.() -> Unit): List<PoseFrame> = SceneBuilder(fps).apply(build).frames

class Judged(val frames: List<JudgedFrame>, val cancelled: Int) {
    val falls: List<FallDetection> get() = frames.mapNotNull { it.fall }
}

fun judge(frames: List<PoseFrame>, rules: DetectionRules = TEST_RULES): Judged {
    val judge = FallJudge(rules)
    return Judged(frames.mapNotNull(judge::onFrame), judge.cancelledCandidateCount)
}
