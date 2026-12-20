package cloud.carenoteai.detect.config

import org.json.JSONArray
import org.json.JSONObject

/**
 * 감지 앱이 쓰는 기기 설정값(02 F-DEV-06). 서버 설정 응답(06장 3-9, contracts `DeviceConfigResponse`)의 `detection.device` 절에서 읽습니다.
 * 코드에 기본값을 두지 않습니다. 값이 없거나 형식이 틀리면 [InvalidDeviceConfigException]을 던지고, 부르는 쪽은 그 응답을 버립니다.
 * 예외는 선택 칸인 영상 송출 화질(`detection.live`)입니다. 칸이 없는 응답(이 칸을 주기 전의 서버)이면 [LiveVideoQuality.DEFAULT]를 씁니다(06장 3-9, 부록 B 365번).
 */
data class DeviceConfig(
    /** 추론 fps(`detection.device.inferenceFps`). 프레임을 이 빈도로만 MediaPipe에 넘깁니다. */
    val inferenceFps: Int,
    /** 서버 설정을 다시 받는 주기(분, `detection.device.configPollMin`) */
    val configPollMin: Int,
    /** heartbeat를 보내는 주기(초, `detection.device.heartbeatIntervalSec`, 02 F-DEV-04 1번) */
    val heartbeatIntervalSec: Int,
    /** 기기 온도가 높을 때 차례로 낮추는 추론 fps(`detection.device.thermalFpsSteps`, G-16) */
    val thermalFpsSteps: List<Int>,
    /** 이 온도(℃) 이상이면 추론 fps를 한 단계 낮춥니다(`detection.device.highTempC`, G-03) */
    val highTempC: Int,
    /** 카메라를 열지 못한 채 이만큼(분) 지나면 heartbeat에 카메라 실패를 싣습니다(`detection.device.cameraFailMin`, G-03) */
    val cameraFailMin: Int,
    /** 프레임 평균 밝기(0~255)가 이보다 낮으면 어두움 후보(`detection.device.darkLumaThreshold`, 부록 B 182번) */
    val darkLumaThreshold: Int,
    /** 어두움 후보가 이만큼(초) 이어지면 `isTooDark`(`detection.device.darkConfirmSec`, 부록 B 182번) */
    val darkConfirmSec: Int,
    /** 상태 조회(`GET /devices/{deviceId}/state`) 주기, 평소(초, `detection.device.statePollSec`, G-03, 03 F-DET-07 4번) */
    val statePollSec: Int,
    /** 상태 조회 주기, 사건 모드(초, `detection.device.statePollIncidentSec`, G-03) */
    val statePollIncidentSec: Int,
    /** 서버에 이만큼(분) 닿지 않으면 사건 모드를 멈춥니다(`detection.device.incidentUnreachableStopMin`, G-03) */
    val incidentUnreachableStopMin: Int,
    /** 사건 모드의 실시간 좌표 전송 빈도(초당, `detection.incident.skeletonStreamFps`, 03 F-DET-07 1번) */
    val skeletonStreamFps: Int,
    /** 영상 송출 화질(`detection.live`, 03 F-LIVE-03 7번, 부록 B 365번). 칸이 없으면 [LiveVideoQuality.DEFAULT] */
    val liveVideo: LiveVideoQuality = LiveVideoQuality.DEFAULT,
    /**
     * 느려져 멈춘 송출을 다시 보내기 전에 풀린 상태가 이어져야 하는 시간(초, `detection.live.streamResumeHoldSec`, 03 F-DET-07, #1017).
     * 칸이 없으면 `null`이고, 그때는 느려져도 송출을 멈추지 않습니다(이 칸을 주기 전의 동작).
     */
    val streamResumeHoldSec: Int? = null,
) {
    companion object {
        // 아래 `KEY_` 상수는 `const val KEY_… = "절.키"` 형식을 유지해야 합니다. 시험 자원을 만드는 app/build.gradle.kts가 이 형식을 정규식으로 읽습니다.
        // `절.키`는 서버 응답 `detection` 아래의 경로입니다(config/detection.yaml `common.절.키`의 camelCase).
        const val KEY_INFERENCE_FPS = "device.inferenceFps"
        const val KEY_CONFIG_POLL_MIN = "device.configPollMin"
        const val KEY_HEARTBEAT_INTERVAL_SEC = "device.heartbeatIntervalSec"
        const val KEY_THERMAL_FPS_STEPS = "device.thermalFpsSteps"
        const val KEY_HIGH_TEMP_C = "device.highTempC"
        const val KEY_CAMERA_FAIL_MIN = "device.cameraFailMin"
        const val KEY_DARK_LUMA_THRESHOLD = "device.darkLumaThreshold"
        const val KEY_DARK_CONFIRM_SEC = "device.darkConfirmSec"
        const val KEY_STATE_POLL_SEC = "device.statePollSec"
        const val KEY_STATE_POLL_INCIDENT_SEC = "device.statePollIncidentSec"
        const val KEY_INCIDENT_UNREACHABLE_STOP_MIN = "device.incidentUnreachableStopMin"
        const val KEY_SKELETON_STREAM_FPS = "incident.skeletonStreamFps"

        // 선택 칸(06장 3-9 `detection.live`, 부록 B 365번). 칸이 없으면 기본값을 쓰고, 값이 있는데 양의 정수가 아니면 다른 키처럼 응답을 버립니다.
        // `KEY_`가 아니라서 [KEYS]와 시험 자원 생성(app/build.gradle.kts)에 들어가지 않습니다.
        const val OPTIONAL_KEY_LIVE_VIDEO_WIDTH = "live.videoWidth"
        const val OPTIONAL_KEY_LIVE_VIDEO_HEIGHT = "live.videoHeight"
        const val OPTIONAL_KEY_LIVE_VIDEO_FPS = "live.videoFps"
        /** 선택 칸(06장 3-9, #1017). 칸이 없으면 기본값 대신 `null`(멈추지 않음)입니다. */
        const val OPTIONAL_KEY_LIVE_STREAM_RESUME_HOLD_SEC = "live.streamResumeHoldSec"

        /** 밝기 값의 최댓값(8비트). 설정값이 아니라 값의 범위입니다(contracts `darkLumaThreshold` 0~255). */
        private const val LUMA_MAX = 255 // 숫자 허용: 8비트 밝기의 최댓값(값의 범위)

        /** 앱이 읽는 키 전체. 키를 더하면 `KEY_` 상수를 만들고 여기에 더합니다. `DeviceConfigTest`가 둘이 같은지 확인합니다. */
        val KEYS: List<String> = listOf(
            KEY_INFERENCE_FPS,
            KEY_CONFIG_POLL_MIN,
            KEY_HEARTBEAT_INTERVAL_SEC,
            KEY_THERMAL_FPS_STEPS,
            KEY_HIGH_TEMP_C,
            KEY_CAMERA_FAIL_MIN,
            KEY_DARK_LUMA_THRESHOLD,
            KEY_DARK_CONFIRM_SEC,
            KEY_STATE_POLL_SEC,
            KEY_STATE_POLL_INCIDENT_SEC,
            KEY_INCIDENT_UNREACHABLE_STOP_MIN,
            KEY_SKELETON_STREAM_FPS,
        )

        /** 서버 응답의 `detection` 객체에서 읽습니다. */
        fun fromDetection(detection: JSONObject): DeviceConfig = DeviceConfig(
            inferenceFps = requirePositiveInt(detection, KEY_INFERENCE_FPS),
            configPollMin = requirePositiveInt(detection, KEY_CONFIG_POLL_MIN),
            heartbeatIntervalSec = requirePositiveInt(detection, KEY_HEARTBEAT_INTERVAL_SEC),
            thermalFpsSteps = requirePositiveIntList(detection, KEY_THERMAL_FPS_STEPS),
            highTempC = requirePositiveInt(detection, KEY_HIGH_TEMP_C),
            cameraFailMin = requirePositiveInt(detection, KEY_CAMERA_FAIL_MIN),
            darkLumaThreshold = requireIntIn(detection, KEY_DARK_LUMA_THRESHOLD, 0..LUMA_MAX),
            darkConfirmSec = requirePositiveInt(detection, KEY_DARK_CONFIRM_SEC),
            statePollSec = requirePositiveInt(detection, KEY_STATE_POLL_SEC),
            statePollIncidentSec = requirePositiveInt(detection, KEY_STATE_POLL_INCIDENT_SEC),
            incidentUnreachableStopMin = requirePositiveInt(detection, KEY_INCIDENT_UNREACHABLE_STOP_MIN),
            skeletonStreamFps = requirePositiveInt(detection, KEY_SKELETON_STREAM_FPS),
            liveVideo = LiveVideoQuality(
                width = optionalPositiveInt(detection, OPTIONAL_KEY_LIVE_VIDEO_WIDTH) ?: LiveVideoQuality.DEFAULT.width,
                height = optionalPositiveInt(detection, OPTIONAL_KEY_LIVE_VIDEO_HEIGHT) ?: LiveVideoQuality.DEFAULT.height,
                fps = optionalPositiveInt(detection, OPTIONAL_KEY_LIVE_VIDEO_FPS) ?: LiveVideoQuality.DEFAULT.fps,
            ),
            streamResumeHoldSec = optionalPositiveInt(detection, OPTIONAL_KEY_LIVE_STREAM_RESUME_HOLD_SEC),
        )

        private fun valueOf(detection: JSONObject, key: String): Any {
            val value = detection.optJSONObject(key.substringBefore('.'))?.opt(key.substringAfter('.'))
            if (value == null || value == JSONObject.NULL) {
                throw InvalidDeviceConfigException("설정 값이 없습니다: $key")
            }
            return value
        }

        private fun intOrNull(value: Any): Int? =
            if (value is Number && value.toDouble() == value.toInt().toDouble()) value.toInt() else null

        private fun requirePositiveInt(detection: JSONObject, key: String): Int =
            intOrNull(valueOf(detection, key))?.takeIf { it > 0 } ?: throw InvalidDeviceConfigException("설정 값이 양의 정수가 아닙니다: $key")

        /** 칸이 없으면 null. 칸이 있으면 [requirePositiveInt]와 같습니다(`null` 값도 오류). */
        private fun optionalPositiveInt(detection: JSONObject, key: String): Int? {
            val section = detection.optJSONObject(key.substringBefore('.')) ?: return null
            if (!section.has(key.substringAfter('.'))) return null
            return requirePositiveInt(detection, key)
        }

        private fun requireIntIn(detection: JSONObject, key: String, range: IntRange): Int =
            intOrNull(valueOf(detection, key))?.takeIf { it in range } ?: throw InvalidDeviceConfigException("설정 값이 범위 밖입니다: $key")

        /** 양의 정수 배열(한 개 이상). contracts `thermalFpsSteps`와 같습니다. */
        private fun requirePositiveIntList(detection: JSONObject, key: String): List<Int> {
            val array = valueOf(detection, key) as? JSONArray ?: throw InvalidDeviceConfigException("설정 값이 배열이 아닙니다: $key")
            val values = (0 until array.length()).map { index ->
                intOrNull(array.get(index))?.takeIf { it > 0 } ?: throw InvalidDeviceConfigException("설정 값이 양의 정수 배열이 아닙니다: $key")
            }
            if (values.isEmpty()) throw InvalidDeviceConfigException("설정 값이 비었습니다: $key")
            return values
        }
    }
}

class InvalidDeviceConfigException(message: String, cause: Throwable? = null) : IllegalStateException(message, cause)
