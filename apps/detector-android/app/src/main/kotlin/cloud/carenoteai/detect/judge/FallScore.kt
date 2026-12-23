package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.config.DetectionRules

/** 낙상 특징값. contracts의 `FallFeatures`와 같은 이름입니다. */
data class FallFeatures(
    val hipDropSpeed: Double,
    val torsoAngleChangeDeg: Double,
    val torsoAngleChangeSec: Double,
    val boxRatioFlipped: Boolean,
    val stillSec: Double,
    /**
     * 낙상 후보 시각이 평소 취침 시간대인지(contracts 선택 칸, 06장 8-3). 서버 시각으로 보정한 한국 시간으로 정합니다([cloud.carenoteai.detect.config.TimeContext]).
     * 취침 시간대를 모르면(설정에 값이 없거나 형식이 틀림) `null`이고 이벤트에 싣지 않습니다.
     */
    val isSleepHours: Boolean? = null,
)

/**
 * 의심 점수(03 F-DET-02 표). 서버 `backend/api/src/devices/fall-verification.ts`의 `recomputeFallScore`와 같은 식이어야 합니다.
 * 하나를 고치면 다른 쪽도 고치고, 두 쪽이 같이 읽는 `fixtures/fall-score-cases.json`으로 확인합니다.
 * 시간대 맥락 가점(`fall.time_context_weight`)은 [FallFeatures.isSleepHours]가 `false`일 때만 더합니다. `null`(모름)이면 더하지 않습니다.
 * 서버는 특징값에 이 가점이 없으므로, 기기 점수가 네 항목 합보다 정확히 이 값만큼 클 때 가점을 더한 것으로 봅니다(03 F-DET-02, 부록 B 242번).
 */
class FallScore(private val rules: DetectionRules) {
    fun isHipDropped(hipDropSpeed: Double): Boolean = hipDropSpeed > rules.hipDropRatio / rules.hipDropWindowSec

    fun isTorsoChanged(deg: Double, sec: Double): Boolean = deg >= rules.torsoChangeDeg && sec <= rules.torsoChangeWindowSec

    fun isStillLongEnough(stillSec: Double): Boolean = stillSec > rules.stillAfterLyingSec

    fun of(features: FallFeatures): Double = parts(features).total

    /** 항목마다 붙은 점수. 붙지 않은 항목은 0입니다. */
    fun parts(features: FallFeatures) = FallScoreParts(
        hipDrop = if (isHipDropped(features.hipDropSpeed)) rules.weightHipDrop else 0.0,
        torsoChange = if (isTorsoChanged(features.torsoAngleChangeDeg, features.torsoAngleChangeSec)) rules.weightTorsoChange else 0.0,
        boxFlip = if (features.boxRatioFlipped) rules.weightBoxFlip else 0.0,
        still = if (isStillLongEnough(features.stillSec)) rules.weightStill else 0.0,
        timeContext = if (features.isSleepHours == false) rules.timeContextWeight else 0.0,
    )
}

/** 의심 점수의 항목별 점수. 합이 의심 점수입니다. */
data class FallScoreParts(val hipDrop: Double, val torsoChange: Double, val boxFlip: Double, val still: Double, val timeContext: Double) {
    val total: Double get() = hipDrop + torsoChange + boxFlip + still + timeContext
}
