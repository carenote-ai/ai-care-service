package cloud.carenoteai.detect.config

import org.json.JSONObject

/**
 * 감지 앱이 쓰는 감지 설정값(02 F-DEV-06). 키 이름은 config/detection.yaml의 `common.device`와 같습니다.
 * 코드에 기본값을 두지 않습니다. 값이 없거나 형식이 틀리면 [InvalidDeviceConfigException]을 던지고, 부르는 쪽은 감지를 시작하지 않습니다.
 */
data class DeviceConfig(
    /** 추론 fps(`inference_fps`). 프레임을 이 빈도로만 MediaPipe에 넘깁니다. */
    val inferenceFps: Int,
    /** 서버 설정을 다시 받는 주기(`config_poll_min`). 서버 설정 받기는 #95 API가 들어오면 붙입니다. */
    val configPollMin: Int,
    val source: Source,
) {
    enum class Source {
        /** 빌드 때 config/detection.yaml에서 넣은 값(assets/default-config.json). #95 전까지 씁니다. */
        BUILD_DEFAULT,

        /** 서버 `GET /devices/{deviceId}/config`(#95)로 받은 값 */
        SERVER,
    }

    companion object {
        // 아래 `KEY_` 상수는 `const val KEY_… = "…"` 형식을 유지해야 합니다. app/build.gradle.kts가 이 형식을 정규식으로 읽습니다.
        const val KEY_INFERENCE_FPS = "inference_fps"
        const val KEY_CONFIG_POLL_MIN = "config_poll_min"

        /**
         * 앱이 읽는 키 전체. 빌드(`generateDefaultDeviceConfig`)가 위 `KEY_` 상수를 읽어 기본 설정 자원에 이 키만 넣습니다.
         * 뒤 이슈(#118 heartbeat 등)가 키를 더하면 `KEY_` 상수를 만들고 여기에 더합니다. `DeviceConfigTest`가 둘이 같은지 확인합니다.
         */
        val KEYS: List<String> = listOf(KEY_INFERENCE_FPS, KEY_CONFIG_POLL_MIN)

        /** `{ "device": { ... } }` 형식의 기본 설정 자원을 읽습니다. */
        fun fromBuildDefault(json: String): DeviceConfig {
            val root = try {
                JSONObject(json)
            } catch (e: org.json.JSONException) {
                throw InvalidDeviceConfigException("기본 설정 자원을 읽지 못했습니다.", e)
            }
            val device = root.optJSONObject("device") ?: throw InvalidDeviceConfigException("기본 설정 자원에 device가 없습니다.")
            return fromDeviceSection(device, Source.BUILD_DEFAULT)
        }

        fun fromDeviceSection(device: JSONObject, source: Source): DeviceConfig = DeviceConfig(
            inferenceFps = requirePositiveInt(device, KEY_INFERENCE_FPS),
            configPollMin = requirePositiveInt(device, KEY_CONFIG_POLL_MIN),
            source = source,
        )

        private fun requirePositiveInt(device: JSONObject, key: String): Int {
            if (!device.has(key) || device.isNull(key)) {
                throw InvalidDeviceConfigException("설정 값이 없습니다: $key")
            }
            val value = device.get(key)
            if (value !is Number || value.toDouble() != value.toInt().toDouble() || value.toInt() <= 0) {
                throw InvalidDeviceConfigException("설정 값이 양의 정수가 아닙니다: $key")
            }
            return value.toInt()
        }
    }
}

class InvalidDeviceConfigException(message: String, cause: Throwable? = null) : IllegalStateException(message, cause)
