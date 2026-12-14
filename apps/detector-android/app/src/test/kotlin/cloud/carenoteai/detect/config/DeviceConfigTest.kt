package cloud.carenoteai.detect.config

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
        assertEquals(DeviceConfig.KEYS.toSet(), keys)
        val config = DeviceConfig.fromDetection(detection)
        assertEquals(detection.getJSONObject("device").getInt("inferenceFps"), config.inferenceFps)
    }

    @Test
    fun `서버 응답의 detection device 값을 그대로 읽는다`() {
        val detection = contractResponse().getJSONObject("data").getJSONObject("detection")
        detection.getJSONObject("device").put("inferenceFps", 7).put("configPollMin", 3)
        assertEquals(DeviceConfig(inferenceFps = 7, configPollMin = 3), DeviceConfig.fromDetection(detection))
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
