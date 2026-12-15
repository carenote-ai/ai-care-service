package cloud.carenoteai.detect.config

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** 감지 설정의 `detection.shadow.modelSha256`(06장 3-9, contracts `DeviceConfigShadow`) 읽기 */
class ShadowModelSettingsTest {
    private val sha = "0123456789abcdef".repeat(4)

    private fun parse(value: Any?): DeviceSettings = DeviceSettings.parse(
        responseText { data -> data.getJSONObject("detection").getJSONObject("shadow").put("modelSha256", value) },
    )

    @Test
    fun `해시가 있으면 읽는다`() {
        assertEquals(sha, parse(sha).shadowModelSha256)
    }

    @Test
    fun `칸이 없거나 null이면 null이다`() {
        assertNull(DeviceSettings.parse(responseText { it.getJSONObject("detection").getJSONObject("shadow").remove("modelSha256") }).shadowModelSha256)
        assertNull(parse(JSONObject.NULL).shadowModelSha256)
    }

    @Test
    fun `형식이 틀린 해시는 설정 전체를 버리지 않고 null로 읽는다`() {
        val settings = parse(sha.uppercase())
        assertNull(settings.shadowModelSha256)
        assertEquals("3f9c0a1b7d2e", settings.configVersion)
        assertNull(parse(12).shadowModelSha256)
    }
}
