package cloud.carenoteai.detect.config

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class DeviceConfigTest {
    @Test
    fun `앱이 읽는 기기 키가 config detection yaml common device에 있고 그 값을 읽는다`() {
        // 키가 yaml에서 빠지면 시험 자원을 만드는 빌드 단계(generateTestDetectionConfig)가 먼저 실패합니다.
        val detection = yamlDetection()
        val keys = detection.getJSONObject("device").keys().asSequence().map { "device.$it" }.toSet()
        assertEquals(DeviceConfig.KEYS.filter { it.startsWith("device.") }.toSet(), keys)
        val incidentKeys = detection.getJSONObject("incident").keys().asSequence().map { "incident.$it" }.toSet()
        assertEquals(DeviceConfig.KEYS.filter { it.startsWith("incident.") }.toSet(), incidentKeys)
        val config = DeviceConfig.fromDetection(detection)
        assertEquals(detection.getJSONObject("device").getInt("inferenceFps"), config.inferenceFps)
    }

    @Test
    fun `서버 응답의 detection device 값을 그대로 읽는다`() {
        val detection = contractResponse().getJSONObject("data").getJSONObject("detection")
        detection.getJSONObject("device").put("inferenceFps", 7).put("configPollMin", 3)
            .put("heartbeatIntervalSec", 30).put("thermalFpsSteps", JSONArray(listOf(6, 3))).put("highTempC", 40)
            .put("cameraFailMin", 2).put("darkLumaThreshold", 0).put("darkConfirmSec", 4)
            .put("statePollSec", 50).put("statePollIncidentSec", 20).put("incidentUnreachableStopMin", 15)
        detection.getJSONObject("incident").put("skeletonStreamFps", 4)
        assertEquals(
            DeviceConfig(
                inferenceFps = 7,
                configPollMin = 3,
                heartbeatIntervalSec = 30,
                thermalFpsSteps = listOf(6, 3),
                highTempC = 40,
                cameraFailMin = 2,
                darkLumaThreshold = 0,
                darkConfirmSec = 4,
                statePollSec = 50,
                statePollIncidentSec = 20,
                incidentUnreachableStopMin = 15,
                skeletonStreamFps = 4,
            ),
            DeviceConfig.fromDetection(detection),
        )
    }

    @Test
    fun `heartbeat·발열·카메라·어두움 키가 없거나 형식이 틀리면 기본값을 쓰지 않고 실패한다 (#118)`() {
        val bad = mapOf(
            "heartbeatIntervalSec" to listOf(null, 0, 1.5),
            "thermalFpsSteps" to listOf(null, 10, JSONArray(), JSONArray(listOf(10, 0)), JSONArray(listOf(10, "5"))),
            "highTempC" to listOf(null, 0, 45.5),
            "cameraFailMin" to listOf(null, -1, "5"),
            "darkLumaThreshold" to listOf(null, -1, 256, 40.5),
            "darkConfirmSec" to listOf(null, 0),
            "statePollSec" to listOf(null, 0),
            "statePollIncidentSec" to listOf(null, -1),
            "incidentUnreachableStopMin" to listOf(null, 1.5),
        )
        for ((key, values) in bad) {
            for (value in values) {
                val detection = contractResponse().getJSONObject("data").getJSONObject("detection")
                if (value == null) detection.getJSONObject("device").remove(key) else detection.getJSONObject("device").put(key, value)
                assertThrows("$key=$value", InvalidDeviceConfigException::class.java) { DeviceConfig.fromDetection(detection) }
            }
        }
    }

    @Test
    fun `좌표 전송 빈도 키가 없거나 양의 정수가 아니면 실패한다 (#122)`() {
        for (value in listOf(null, 0, "5")) {
            val detection = contractResponse().getJSONObject("data").getJSONObject("detection")
            if (value == null) detection.getJSONObject("incident").remove("skeletonStreamFps") else detection.getJSONObject("incident").put("skeletonStreamFps", value)
            assertThrows("skeletonStreamFps=$value", InvalidDeviceConfigException::class.java) { DeviceConfig.fromDetection(detection) }
        }
    }

    @Test
    fun `키가 없거나 비었거나 양의 정수가 아니면 기본값을 쓰지 않고 실패한다`() {
        listOf(null, JSONObject.NULL, 0, -1, 1.5, "15").forEach { value ->
            val detection = contractResponse().getJSONObject("data").getJSONObject("detection")
            if (value == null) detection.getJSONObject("device").remove("inferenceFps") else detection.getJSONObject("device").put("inferenceFps", value)
            assertThrows("$value", InvalidDeviceConfigException::class.java) { DeviceConfig.fromDetection(detection) }
        }
        assertThrows(InvalidDeviceConfigException::class.java) { DeviceConfig.fromDetection(JSONObject()) }
    }
}
