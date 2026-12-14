package cloud.carenoteai.detect.config

import org.json.JSONObject

/**
 * 감지 앱이 쓰는 기기 설정값(02 F-DEV-06). 서버 설정 응답(06장 3-9, contracts `DeviceConfigResponse`)의 `detection.device` 절에서 읽습니다.
 * 코드에 기본값을 두지 않습니다. 값이 없거나 형식이 틀리면 [InvalidDeviceConfigException]을 던지고, 부르는 쪽은 그 응답을 버립니다.
 */
data class DeviceConfig(
    /** 추론 fps(`detection.device.inferenceFps`). 프레임을 이 빈도로만 MediaPipe에 넘깁니다. */
    val inferenceFps: Int,
    /** 서버 설정을 다시 받는 주기(분, `detection.device.configPollMin`) */
    val configPollMin: Int,
) {
    companion object {
        // 아래 `KEY_` 상수는 `const val KEY_… = "절.키"` 형식을 유지해야 합니다. 시험 자원을 만드는 app/build.gradle.kts가 이 형식을 정규식으로 읽습니다.
        // `절.키`는 서버 응답 `detection` 아래의 경로입니다(config/detection.yaml `common.절.키`의 camelCase).
        const val KEY_INFERENCE_FPS = "device.inferenceFps"
        const val KEY_CONFIG_POLL_MIN = "device.configPollMin"

        /** 앱이 읽는 키 전체. 뒤 이슈(#118 heartbeat 등)가 키를 더하면 `KEY_` 상수를 만들고 여기에 더합니다. `DeviceConfigTest`가 둘이 같은지 확인합니다. */
        val KEYS: List<String> = listOf(KEY_INFERENCE_FPS, KEY_CONFIG_POLL_MIN)

        /** 서버 응답의 `detection` 객체에서 읽습니다. */
        fun fromDetection(detection: JSONObject): DeviceConfig = DeviceConfig(
            inferenceFps = requirePositiveInt(detection, KEY_INFERENCE_FPS),
            configPollMin = requirePositiveInt(detection, KEY_CONFIG_POLL_MIN),
        )

        private fun requirePositiveInt(detection: JSONObject, key: String): Int {
            val value = detection.optJSONObject(key.substringBefore('.'))?.opt(key.substringAfter('.'))
            if (value == null || value == JSONObject.NULL) {
                throw InvalidDeviceConfigException("설정 값이 없습니다: $key")
            }
            if (value !is Number || value.toDouble() != value.toInt().toDouble() || value.toInt() <= 0) {
                throw InvalidDeviceConfigException("설정 값이 양의 정수가 아닙니다: $key")
            }
            return value.toInt()
        }
    }
}

class InvalidDeviceConfigException(message: String, cause: Throwable? = null) : IllegalStateException(message, cause)
