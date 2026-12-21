package cloud.carenoteai.detect.config

import org.json.JSONObject

/**
 * 규칙이 놓친 낙상의 기록 전용 메시지(`SHADOW_FALL_RECORD`) 기준값(명세 03 F-DET-02, 부록 B 320번, `[제안]`·보안 확인 전, 이슈 #596).
 * 서버 설정 응답의 `detection.shadow` 절에서 읽습니다. 판정에는 쓰지 않습니다.
 * 값이 없거나 형식이 틀리면 `null`이고, 그때는 기록 전용 메시지를 보내지 않습니다. 이 값 때문에 설정 전체를 버리지 않습니다(판정 값이 우선).
 */
data class ShadowRecordRules(
    /** 창 점수(0~1)가 이 값 이상이고 규칙 낙상 후보가 없으면 보냅니다(`shadow.record_threshold`). */
    val recordThreshold: Double,
    /** 같은 기기에서 마지막으로 보낸 뒤 다시 보내지 않는 시간(초, `shadow.record_min_interval_sec`) */
    val recordMinIntervalSec: Int,
    /** 하루(한국 시간 0시 기준)에 보내는 상한(`shadow.record_max_per_day`) */
    val recordMaxPerDay: Int,
) {
    companion object {
        // 아래 `KEY_` 상수는 `const val KEY_… = "절.키"` 형식을 유지해야 합니다. 시험 자원을 만드는 app/build.gradle.kts가 이 형식을 정규식으로 읽습니다.
        const val KEY_RECORD_THRESHOLD = "shadow.recordThreshold"
        const val KEY_RECORD_MIN_INTERVAL_SEC = "shadow.recordMinIntervalSec"
        const val KEY_RECORD_MAX_PER_DAY = "shadow.recordMaxPerDay"

        /** 서버 응답의 `detection` 객체에서 읽습니다. 하나라도 없거나 틀리면 `null` */
        fun fromDetection(detection: JSONObject): ShadowRecordRules? {
            val threshold = (valueOf(detection, KEY_RECORD_THRESHOLD) as? Number)?.toDouble()?.takeIf { it in 0.0..1.0 } ?: return null
            val interval = intOf(valueOf(detection, KEY_RECORD_MIN_INTERVAL_SEC))?.takeIf { it >= 0 } ?: return null
            val maxPerDay = intOf(valueOf(detection, KEY_RECORD_MAX_PER_DAY))?.takeIf { it >= 0 } ?: return null
            return ShadowRecordRules(threshold, interval, maxPerDay)
        }

        private fun valueOf(detection: JSONObject, key: String): Any? =
            detection.optJSONObject(key.substringBefore('.'))?.opt(key.substringAfter('.'))

        private fun intOf(value: Any?): Int? =
            if (value is Number && value.toDouble() == value.toInt().toDouble()) value.toInt() else null
    }
}
