package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.config.DetectionRules
import cloud.carenoteai.detect.pose.PoseFrame

/**
 * 스켈레톤 보기(`DT-040`)가 점수가 왜 그렇게 나왔는지 보이는 값. 프레임 하나의 판정을 그대로 옮긴 것이고, 판정·전송·로그에는 쓰지 않습니다.
 * [features]와 [parts]는 낙상 후보가 있으면 그 후보의 값, 없으면 최근 동작의 값입니다.
 */
data class FallDebug(
    val atMs: Long,
    val features: FallFeatures,
    val parts: FallScoreParts,
    val hasCandidate: Boolean,
    /** 이 프레임의 판정에 쓴 기준 */
    val rules: DetectionRules,
    val joints: SeenJoints,
    /** 이 프레임의 몸. 어깨나 엉덩이가 보이지 않으면 `null` */
    val body: BodyMeasure?,
    /** 하강을 재는 기준선(직전에 곧게 있던 모습). 아직 못 봤으면 `null` */
    val baseline: Baseline?,
) {
    val score: Double get() = parts.total

    /** 하강 점수가 붙으려면 넘어야 하는 속도(신체 길이/초) */
    val hipDropLimit: Double get() = rules.hipDropRatio / rules.hipDropWindowSec
}

/** 신뢰도 기준을 넘어 판정에 쓸 수 있는 관절. 좌우 중 한쪽만 보여도 보이는 것으로 봅니다. */
data class SeenJoints(val shoulder: Boolean, val hip: Boolean, val knee: Boolean, val ankle: Boolean) {
    companion object {
        fun of(frame: PoseFrame, minConfidence: Double): SeenJoints {
            fun seen(vararg joints: PoseJoint) = joints.any { joint -> (frame.landmarks.getOrNull(joint.ordinal)?.confidence ?: 0f) >= minConfidence }
            return SeenJoints(
                shoulder = seen(PoseJoint.LEFT_SHOULDER, PoseJoint.RIGHT_SHOULDER),
                hip = seen(PoseJoint.LEFT_HIP, PoseJoint.RIGHT_HIP),
                knee = seen(PoseJoint.LEFT_KNEE, PoseJoint.RIGHT_KNEE),
                ankle = seen(PoseJoint.LEFT_ANKLE, PoseJoint.RIGHT_ANKLE),
            )
        }
    }
}

/**
 * 최근 [windowMs] 동안 점수가 가장 높았던 때의 값. 후보가 없으면 점수가 1초 남짓 뒤 0으로 돌아가므로, 넘어진 사람이 일어나 볼 수 있게 남깁니다.
 * 점수가 같으면 하강이 더 빠른 때를 고릅니다. 한 스레드(분석 스레드)에서만 씁니다.
 */
class FallPeak(private val windowMs: Long) {
    private val recent = ArrayDeque<FallDebug>()

    fun reset() = recent.clear()

    fun add(debug: FallDebug): FallDebug {
        recent.addLast(debug)
        while (recent.first().atMs < debug.atMs - windowMs) recent.removeFirst()
        return recent.maxWith(compareBy({ it.score }, { it.features.hipDropSpeed }))
    }
}
