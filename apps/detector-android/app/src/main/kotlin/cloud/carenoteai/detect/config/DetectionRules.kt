package cloud.carenoteai.detect.config

import org.json.JSONObject

/**
 * 자세 분류와 낙상 판정에 쓰는 설정값(03 F-DET-01·02). 서버 설정 응답(06장 3-9)의 `detection` 아래 `절.키`에서 읽습니다
 * (config/detection.yaml `common.절.키`의 camelCase, 현재 프로필을 합친 값).
 * [DeviceConfig]와 같이 코드에 기본값을 두지 않습니다. 값이 없거나 형식이 틀리면 [InvalidDeviceConfigException]을 던지고, 부르는 쪽은 그 응답을 버립니다.
 */
data class DetectionRules(
    /** `LYING`의 몸통 각도(이상). 수직에서 잰 각도 */
    val lyingTorsoDeg: Double,
    /** 움직임이 적다고 보는 이동량(신체 길이 대비, 미만). 무동작 확인과 `stillSec`에 씁니다(사용자 결정 12/13). */
    val stillMoveRatio: Double,
    val standingTorsoDeg: Double,
    val standingThighRatio: Double,
    val voteWindowSec: Double,
    /** 신뢰도가 이보다 낮은 관절은 안 보이는 것으로 봅니다. 어깨가 둘 다 또는 엉덩이가 둘 다 안 보이면 `UNKNOWN`(사용자 결정 12/13) */
    val minLandmarkConfidence: Double,
    /** 비어 있으면(null) 낙상 이벤트를 내지 않습니다(F-DET-02). */
    val scoreThreshold: Double?,
    val clipBeforeSec: Double,
    val hipDropWindowSec: Double,
    val hipDropRatio: Double,
    val torsoChangeDeg: Double,
    val torsoChangeWindowSec: Double,
    val stillAfterLyingSec: Double,
    val weightHipDrop: Double,
    val weightTorsoChange: Double,
    val weightBoxFlip: Double,
    val weightStill: Double,
    /** 평소 취침 시간대가 아닐 때 더하는 점수(`fall.time_context_weight`, 03 F-DET-02 "시간대 맥락", 부록 B 102번) */
    val timeContextWeight: Double,
    val stillConfirmSec: Double,
    val recoveryHoldSec: Double,
    /**
     * 낙상 후보 뒤 누운 자세를 볼지(`fall.require_lying`, 03 F-DET-02 "누움 조건", 부록 B 327번). `false`면 서 있지 않은 자세(앉음 포함)로 무동작을 확인합니다.
     * 관리자 민감도 '시연(앉아도 감지)'만 `false`입니다. 이 칸이 없는 옛 서버 응답은 `true`(지금 동작)로 읽습니다(contracts 선택 칸, #672).
     */
    val requireLying: Boolean,
    /**
     * 낙상 클립에 넘어진 때(서 있지 않은 자세가 된 때) 뒤로 더 담는 초(`fall.clip_after_sec`, 03 F-DET-03 2번, 부록 B 344번, #785).
     * 이 칸이 없는 옛 서버 응답은 0(직전만 담던 동작)으로 읽습니다(contracts 선택 칸).
     */
    val clipAfterSec: Double = 0.0,
) {
    companion object {
        // 아래 `KEY_` 상수는 `const val KEY_… = "절.키"` 형식을 유지해야 합니다. 시험 자원을 만드는 app/build.gradle.kts가 이 형식을 정규식으로 읽습니다.
        const val KEY_LYING_TORSO_ANGLE_DEG = "lying.torsoAngleDeg"
        const val KEY_LYING_STILL_MOVE_RATIO = "lying.stillMoveRatio"
        const val KEY_POSTURE_STANDING_TORSO_DEG = "posture.standingTorsoDeg"
        const val KEY_POSTURE_STANDING_THIGH_RATIO = "posture.standingThighRatio"
        const val KEY_POSTURE_VOTE_WINDOW_SEC = "posture.voteWindowSec"
        const val KEY_POSTURE_MIN_LANDMARK_CONFIDENCE = "posture.minLandmarkConfidence"
        const val KEY_FALL_SCORE_THRESHOLD = "fall.scoreThreshold"
        const val KEY_FALL_CLIP_BEFORE_SEC = "fall.clipBeforeSec"
        const val KEY_FALL_HIP_DROP_WINDOW_SEC = "fall.hipDropWindowSec"
        const val KEY_FALL_HIP_DROP_RATIO = "fall.hipDropRatio"
        const val KEY_FALL_TORSO_CHANGE_DEG = "fall.torsoChangeDeg"
        const val KEY_FALL_TORSO_CHANGE_WINDOW_SEC = "fall.torsoChangeWindowSec"
        const val KEY_FALL_STILL_AFTER_LYING_SEC = "fall.stillAfterLyingSec"
        const val KEY_FALL_WEIGHT_HIP_DROP = "fall.weightHipDrop"
        const val KEY_FALL_WEIGHT_TORSO_CHANGE = "fall.weightTorsoChange"
        const val KEY_FALL_WEIGHT_BOX_FLIP = "fall.weightBoxFlip"
        const val KEY_FALL_WEIGHT_STILL = "fall.weightStill"
        const val KEY_FALL_TIME_CONTEXT_WEIGHT = "fall.timeContextWeight"
        const val KEY_ALERT_STILL_CONFIRM_SEC = "alert.stillConfirmSec"
        const val KEY_ALERT_RECOVERY_HOLD_SEC = "alert.recoveryHoldSec"

        // 선택 칸이라 `KEY_`로 시작하지 않게 둡니다. app/build.gradle.kts의 시험 자원 생성과 DetectionRulesTest는 `KEY_` 키를 모두 꼭 있어야 하는 숫자로 봅니다.
        const val OPTIONAL_KEY_FALL_REQUIRE_LYING = "fall.requireLying"
        const val OPTIONAL_KEY_FALL_CLIP_AFTER_SEC = "fall.clipAfterSec"

        /** 서버 응답의 `detection` 객체(`{ "fall": { ... }, "posture": { ... }, ... }`)에서 읽습니다. */
        fun fromDetection(root: JSONObject): DetectionRules {
            return DetectionRules(
                lyingTorsoDeg = positive(root, KEY_LYING_TORSO_ANGLE_DEG),
                stillMoveRatio = positive(root, KEY_LYING_STILL_MOVE_RATIO),
                standingTorsoDeg = positive(root, KEY_POSTURE_STANDING_TORSO_DEG),
                standingThighRatio = positive(root, KEY_POSTURE_STANDING_THIGH_RATIO),
                voteWindowSec = positive(root, KEY_POSTURE_VOTE_WINDOW_SEC),
                minLandmarkConfidence = notNegative(root, KEY_POSTURE_MIN_LANDMARK_CONFIDENCE),
                scoreThreshold = if (isPresentNull(root, KEY_FALL_SCORE_THRESHOLD)) null else notNegative(root, KEY_FALL_SCORE_THRESHOLD),
                clipBeforeSec = positive(root, KEY_FALL_CLIP_BEFORE_SEC),
                hipDropWindowSec = positive(root, KEY_FALL_HIP_DROP_WINDOW_SEC),
                hipDropRatio = positive(root, KEY_FALL_HIP_DROP_RATIO),
                torsoChangeDeg = positive(root, KEY_FALL_TORSO_CHANGE_DEG),
                torsoChangeWindowSec = positive(root, KEY_FALL_TORSO_CHANGE_WINDOW_SEC),
                stillAfterLyingSec = positive(root, KEY_FALL_STILL_AFTER_LYING_SEC),
                weightHipDrop = notNegative(root, KEY_FALL_WEIGHT_HIP_DROP),
                weightTorsoChange = notNegative(root, KEY_FALL_WEIGHT_TORSO_CHANGE),
                weightBoxFlip = notNegative(root, KEY_FALL_WEIGHT_BOX_FLIP),
                weightStill = notNegative(root, KEY_FALL_WEIGHT_STILL),
                timeContextWeight = notNegative(root, KEY_FALL_TIME_CONTEXT_WEIGHT),
                stillConfirmSec = positive(root, KEY_ALERT_STILL_CONFIRM_SEC),
                recoveryHoldSec = positive(root, KEY_ALERT_RECOVERY_HOLD_SEC),
                requireLying = optionalBoolean(root, OPTIONAL_KEY_FALL_REQUIRE_LYING, absent = true),
                clipAfterSec = if (section(root, OPTIONAL_KEY_FALL_CLIP_AFTER_SEC)?.has(OPTIONAL_KEY_FALL_CLIP_AFTER_SEC.substringAfter('.')) == true) notNegative(root, OPTIONAL_KEY_FALL_CLIP_AFTER_SEC) else 0.0,
            )
        }

        private fun section(root: JSONObject, key: String): JSONObject? = root.optJSONObject(key.substringBefore('.'))

        /** 키는 있고 값이 비어 있음. 키가 아예 없는 것은 오류로 봅니다. */
        private fun isPresentNull(root: JSONObject, key: String): Boolean {
            val section = section(root, key) ?: return false
            val name = key.substringAfter('.')
            return section.has(name) && section.isNull(name)
        }

        /** 키가 없으면 [absent]. 있으면 참·거짓만 받고, 비어 있거나(null) 다른 형식이면 실패합니다. */
        private fun optionalBoolean(root: JSONObject, key: String, absent: Boolean): Boolean {
            val section = section(root, key) ?: return absent
            val name = key.substringAfter('.')
            if (!section.has(name)) {
                return absent
            }
            return section.opt(name) as? Boolean ?: throw InvalidDeviceConfigException("설정 값이 참·거짓이 아닙니다: $key")
        }

        private fun number(root: JSONObject, key: String): Double {
            val value = section(root, key)?.opt(key.substringAfter('.'))
            if (value !is Number || !value.toDouble().isFinite()) {
                throw InvalidDeviceConfigException("설정 값이 없거나 숫자가 아닙니다: $key")
            }
            return value.toDouble()
        }

        private fun positive(root: JSONObject, key: String): Double = number(root, key).also {
            if (it <= 0) throw InvalidDeviceConfigException("설정 값은 0보다 커야 합니다: $key")
        }

        private fun notNegative(root: JSONObject, key: String): Double = number(root, key).also {
            if (it < 0) throw InvalidDeviceConfigException("설정 값은 0 이상이어야 합니다: $key")
        }
    }
}
