package cloud.carenoteai.detect.config

import org.json.JSONObject

/**
 * 장시간 누움 판정에 쓰는 설정값(03 F-DET-04). 서버 설정 응답(06장 3-9)의 `detection.lying` 아래에서 읽습니다
 * (config/detection.yaml `common.lying.키`의 camelCase, 현재 프로필을 합친 값). 무동작 이동량 기준(`lying.stillMoveRatio`)은 [DetectionRules]가 읽습니다.
 * [DeviceConfig]와 같이 코드에 기본값을 두지 않습니다. 값이 없거나 형식이 틀리면 [InvalidDeviceConfigException]을 던지고, 부르는 쪽은 그 응답을 버립니다.
 */
data class LyingRules(
    /** 무동작을 재는 구간(초, `lying.still_window_sec`). 이 구간 동안 이동량이 `lying.still_move_ratio` 미만이어야 무동작입니다. */
    val stillWindowSec: Double,
    /** "바닥 위"의 범위. 엉덩이 높이가 바닥 기준선에서 화면 높이의 이 비율 안(`lying.floor_margin_ratio`, G-49) */
    val floorMarginRatio: Double,
    /** 바닥에 누움 + 무동작(분, `lying.floor_still_min`) */
    val floorStillMin: Double,
    /** 침실 외 카메라에서 누움 + 무동작(분, `lying.non_bedroom_still_min`) */
    val nonBedroomStillMin: Double,
    /** 비취침 시간대에 누움 + 무동작(분, 침실 포함, `lying.daytime_still_min`) */
    val daytimeStillMin: Double,
    /** 취침 시간대에 침실에서 누움 + 무동작(분, `lying.sleep_still_min`) */
    val sleepStillMin: Double,
    /** 회복 확인 대기 중 다시 누움 + 무동작(분, 장소·시간대와 관계없음, `lying.after_recovery_still_min`) */
    val afterRecoveryStillMin: Double,
) {
    companion object {
        // 아래 `KEY_` 상수는 `const val KEY_… = "절.키"` 형식을 유지해야 합니다. 시험 자원을 만드는 app/build.gradle.kts가 이 형식을 정규식으로 읽습니다.
        const val KEY_LYING_STILL_WINDOW_SEC = "lying.stillWindowSec"
        const val KEY_LYING_FLOOR_MARGIN_RATIO = "lying.floorMarginRatio"
        const val KEY_LYING_FLOOR_STILL_MIN = "lying.floorStillMin"
        const val KEY_LYING_NON_BEDROOM_STILL_MIN = "lying.nonBedroomStillMin"
        const val KEY_LYING_DAYTIME_STILL_MIN = "lying.daytimeStillMin"
        const val KEY_LYING_SLEEP_STILL_MIN = "lying.sleepStillMin"
        const val KEY_LYING_AFTER_RECOVERY_STILL_MIN = "lying.afterRecoveryStillMin"

        /** 서버 응답의 `detection` 객체에서 읽습니다. */
        fun fromDetection(root: JSONObject): LyingRules = LyingRules(
            stillWindowSec = positive(root, KEY_LYING_STILL_WINDOW_SEC),
            floorMarginRatio = positive(root, KEY_LYING_FLOOR_MARGIN_RATIO),
            floorStillMin = positive(root, KEY_LYING_FLOOR_STILL_MIN),
            nonBedroomStillMin = positive(root, KEY_LYING_NON_BEDROOM_STILL_MIN),
            daytimeStillMin = positive(root, KEY_LYING_DAYTIME_STILL_MIN),
            sleepStillMin = positive(root, KEY_LYING_SLEEP_STILL_MIN),
            afterRecoveryStillMin = positive(root, KEY_LYING_AFTER_RECOVERY_STILL_MIN),
        )

        private fun positive(root: JSONObject, key: String): Double {
            val value = root.optJSONObject(key.substringBefore('.'))?.opt(key.substringAfter('.'))
            if (value !is Number || !value.toDouble().isFinite() || value.toDouble() <= 0) {
                throw InvalidDeviceConfigException("설정 값이 없거나 0보다 큰 숫자가 아닙니다: $key")
            }
            return value.toDouble()
        }
    }
}
