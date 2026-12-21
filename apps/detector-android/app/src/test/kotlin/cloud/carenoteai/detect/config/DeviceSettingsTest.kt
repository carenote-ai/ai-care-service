package cloud.carenoteai.detect.config

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceSettingsTest {
    @Test
    fun `서버 응답을 읽으면 감지 값과 설정 버전이 응답 값과 같다`() {
        val text = responseText("a1b2c3d4e5f6") { data ->
            data.setDetection("device.inferenceFps", 10)
            data.setDetection("fall.scoreThreshold", 65)
            data.setDetection("alert.stillConfirmSec", 20)
        }
        val settings = DeviceSettings.parse(text)
        assertEquals("a1b2c3d4e5f6", settings.configVersion)
        assertEquals(10, settings.device.inferenceFps)
        assertEquals(60, settings.device.configPollMin)
        assertEquals(65.0, settings.rules.scoreThreshold!!, 0.0)
        assertEquals(20.0, settings.rules.stillConfirmSec, 0.0)
        assertNull(settings.minSupportedAppVersion)
        // 받아만 두는 값(취침 시간대, 바닥 기준선, 섀도 값, 서버 시각)은 받은 글 그대로 남습니다.
        val kept = JSONObject(settings.text)
        assertEquals("22:00", kept.getJSONObject("data").getJSONObject("recipient").getString("sleepStart"))
        assertEquals(0.82, kept.getJSONObject("data").getJSONObject("device").getDouble("floorLineY"), 0.0)
        assertEquals(0.58, kept.getJSONObject("data").getJSONObject("detection").getJSONObject("shadow").getDouble("recordThreshold"), 0.0)
        assertTrue(kept.getJSONObject("meta").has("serverTime"))
    }

    @Test
    fun `데모 모드 허용은 참일 때만 참이고, 없거나 형식이 틀려도 설정은 버리지 않는다 (#162)`() {
        assertFalse(DeviceSettings.parse(responseText("v1") {}).isDemoModeAllowed)
        assertTrue(DeviceSettings.parse(responseText("v1") { it.getJSONObject("device").put("isDemoModeAllowed", true) }).isDemoModeAllowed)
        assertFalse(DeviceSettings.parse(responseText("v1") { it.getJSONObject("device").put("isDemoModeAllowed", "true") }).isDemoModeAllowed)
        assertFalse(DeviceSettings.parse(responseText("v1") { it.getJSONObject("device").remove("isDemoModeAllowed") }).isDemoModeAllowed)
        assertFalse(DeviceSettings.parse(responseText("v1") { it.remove("device") }).isDemoModeAllowed)
    }

    @Test
    fun `대상자 운영 상태는 ACTIVE일 때만 운영 중이고, 칸이 없거나 형식이 틀리면 운영 중으로 읽는다 (#958)`() {
        fun withStatus(status: Any?) = DeviceSettings.parse(responseText("v1") { it.getJSONObject("recipient").put("status", status) })
        assertTrue(withStatus("ACTIVE").isRecipientActive)
        assertFalse(withStatus("PREPARING").isRecipientActive)
        assertFalse(withStatus("INACTIVE").isRecipientActive)
        assertTrue(DeviceSettings.parse(responseText("v1") { it.getJSONObject("recipient").remove("status") }).isRecipientActive)
        assertTrue(withStatus(1).isRecipientActive)
        assertTrue(DeviceSettings.parse(responseText("v1") { it.remove("recipient") }).isRecipientActive)
    }

    @Test
    fun `설정 버전·detection·최소 버전 칸이 빠지거나 형식이 틀리면 응답 전체를 버린다`() {
        val broken = listOf<(JSONObject) -> Unit>(
            { it.remove("configVersion") },
            { it.put("configVersion", "") },
            { it.put("configVersion", 12) },
            { it.put("configVersion", "x".repeat(65)) },
            { it.remove("detection") },
            { it.remove("minSupportedAppVersion") },
            { it.put("minSupportedAppVersion", 1) },
            { it.setDetection("fall.weightStill", null) },
            { it.setDetection("device.configPollMin", 0) },
        )
        broken.forEachIndexed { i, edit ->
            assertThrows("$i", InvalidDeviceConfigException::class.java) { DeviceSettings.parse(responseText(edit = edit)) }
        }
        assertThrows(InvalidDeviceConfigException::class.java) { DeviceSettings.parse("""{"meta":{}}""") }
        assertThrows(InvalidDeviceConfigException::class.java) { DeviceSettings.parse("not json") }
    }

    @Test
    fun `최소 지원 버전보다 낮으면 업데이트 필요이고 비어 있거나 형식이 아니면 검사하지 않는다`() {
        fun settings(min: Any?) = DeviceSettings.parse(responseText { it.put("minSupportedAppVersion", min ?: JSONObject.NULL) })
        assertTrue(settings("1.10.0").isUpdateNeeded("1.9.9"))
        assertFalse(settings("1.9.0").isUpdateNeeded("1.10.0"))
        assertFalse(settings("1.2.0").isUpdateNeeded("1.2.0"))
        assertFalse(settings(null).isUpdateNeeded("0.0.1"))
        assertFalse(settings("1.2").isUpdateNeeded("0.0.1"))
        assertFalse(settings("2.0.0").isUpdateNeeded("1.0.0-debug"))
    }
}
