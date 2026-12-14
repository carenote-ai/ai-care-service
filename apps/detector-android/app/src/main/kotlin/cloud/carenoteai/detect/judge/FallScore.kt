package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.config.DetectionRules

/** 낙상 특징값. contracts의 `FallFeatures`와 같은 이름입니다. 취침 시간대(`isSleepHours`)는 #95 전까지 싣지 않습니다(사용자 결정 12/13). */
data class FallFeatures(
    val hipDropSpeed: Double,
    val torsoAngleChangeDeg: Double,
    val torsoAngleChangeSec: Double,
    val boxRatioFlipped: Boolean,
    val stillSec: Double,
)

/**
 * 의심 점수(03 F-DET-02 표). 서버 `backend/api/src/devices/fall-verification.ts`의 `recomputeFallScore`와 같은 식이어야 합니다.
 * 하나를 고치면 다른 쪽도 고치고, 두 쪽이 같이 읽는 `fixtures/fall-score-cases.json`으로 확인합니다.
 * 시간대 맥락 가점(`fall.time_context_weight`)은 취침 시간대를 알 수 있게 되는 #95 전까지 더하지 않습니다.
 */
class FallScore(private val rules: DetectionRules) {
    fun isHipDropped(hipDropSpeed: Double): Boolean = hipDropSpeed > rules.hipDropRatio / rules.hipDropWindowSec

    fun isTorsoChanged(deg: Double, sec: Double): Boolean = deg >= rules.torsoChangeDeg && sec <= rules.torsoChangeWindowSec

    fun isStillLongEnough(stillSec: Double): Boolean = stillSec > rules.stillAfterLyingSec

    fun of(features: FallFeatures): Double {
        var sum = 0.0
        if (isHipDropped(features.hipDropSpeed)) sum += rules.weightHipDrop
        if (isTorsoChanged(features.torsoAngleChangeDeg, features.torsoAngleChangeSec)) sum += rules.weightTorsoChange
        if (features.boxRatioFlipped) sum += rules.weightBoxFlip
        if (isStillLongEnough(features.stillSec)) sum += rules.weightStill
        return sum
    }
}
