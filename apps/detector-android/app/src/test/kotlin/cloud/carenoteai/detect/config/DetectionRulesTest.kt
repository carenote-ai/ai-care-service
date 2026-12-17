package cloud.carenoteai.detect.config

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class DetectionRulesTest {
    private fun detection() = contractResponse().getJSONObject("data").getJSONObject("detection")

    private val keys = Regex("const val KEY_\\w+ = \"(\\w+)\\.(\\w+)\"")
        .findAll(File("src/main/kotlin/cloud/carenoteai/detect/config/DetectionRules.kt").readText())
        .map { it.groupValues[1] to it.groupValues[2] }.toList()

    /** 장시간 누움 판정이 읽는 키([LyingRules], 이슈 #175). 같은 설정 파일의 같은 절에 있습니다. */
    private val lyingKeys = Regex("const val KEY_\\w+ = \"(\\w+)\\.(\\w+)\"")
        .findAll(File("src/main/kotlin/cloud/carenoteai/detect/config/LyingRules.kt").readText())
        .map { it.groupValues[1] to it.groupValues[2] }.toList()

    @Test
    fun `앱이 읽는 판정 키가 모두 config detection yaml common에 있고 그 값을 읽는다`() {
        val detection = yamlDetection()
        val rules = DetectionRules.fromDetection(detection)
        // 값 자체는 config/detection.yaml이 원본이라 시험에 적지 않습니다.
        assertEquals(detection.getJSONObject("posture").getDouble("voteWindowSec"), rules.voteWindowSec, 0.0)
        assertEquals(detection.getJSONObject("alert").getDouble("stillConfirmSec"), rules.stillConfirmSec, 0.0)
        val inJson = listOf("lying", "posture", "fall", "alert").flatMap { s -> detection.getJSONObject(s).keys().asSequence().toList().map { s to it } }
        assertEquals((keys + lyingKeys).toSet(), inJson.toSet())
        val lying = LyingRules.fromDetection(detection)
        assertEquals(detection.getJSONObject("lying").getDouble("sleepStillMin"), lying.sleepStillMin, 0.0)
    }

    @Test
    fun `계약 모양의 서버 응답에서 판정 키를 모두 찾는다`() {
        val detection = detection()
        keys.forEach { (section, key) -> assertEquals("$section.$key", true, detection.getJSONObject(section).has(key)) }
        val rules = DetectionRules.fromDetection(detection)
        assertEquals(detection.getJSONObject("fall").getDouble("torsoChangeDeg"), rules.torsoChangeDeg, 0.0)
        assertEquals(detection.getJSONObject("lying").getDouble("stillMoveRatio"), rules.stillMoveRatio, 0.0)
    }

    @Test
    fun `키가 하나라도 없거나 숫자가 아니거나 음수면 기본값을 쓰지 않고 실패한다`() {
        val breaks = listOf<(JSONObject, String) -> Unit>(
            { section, key -> section.remove(key) },
            { section, key -> section.put(key, "1") },
            { section, key -> section.put(key, -1) },
        )
        keys.forEach { (section, key) ->
            breaks.forEach { breakIt ->
                val json = detection().also { breakIt(it.getJSONObject(section), key) }
                assertThrows("$section.$key", InvalidDeviceConfigException::class.java) { DetectionRules.fromDetection(json) }
            }
        }
    }

    @Test
    fun `점수 임계값만 비어 있어도 된다`() {
        val json = detection()
        json.getJSONObject("fall").put("scoreThreshold", JSONObject.NULL)
        assertNull(DetectionRules.fromDetection(json).scoreThreshold)
        json.getJSONObject("fall").put("clipBeforeSec", JSONObject.NULL)
        assertThrows(InvalidDeviceConfigException::class.java) { DetectionRules.fromDetection(json) }
    }

    @Test
    fun `누움 조건 칸이 없는 옛 응답은 true로 읽고, 있으면 참·거짓만 받는다`() {
        val json = detection()
        assertEquals(false, json.getJSONObject("fall").has("requireLying"))
        assertEquals(true, DetectionRules.fromDetection(json).requireLying)
        assertEquals(true, DetectionRules.fromDetection(yamlDetection()).requireLying)
        json.getJSONObject("fall").put("requireLying", false)
        assertEquals(false, DetectionRules.fromDetection(json).requireLying)
        json.getJSONObject("fall").put("requireLying", true)
        assertEquals(true, DetectionRules.fromDetection(json).requireLying)
        listOf<Any>(JSONObject.NULL, "false", 0).forEach { bad ->
            json.getJSONObject("fall").put("requireLying", bad)
            assertThrows("$bad", InvalidDeviceConfigException::class.java) { DetectionRules.fromDetection(json) }
        }
    }

    @Test
    fun `클립 뒤 길이 칸이 없는 옛 응답은 0으로 읽고, 있으면 0 이상 숫자만 받는다(#785)`() {
        val json = detection()
        assertEquals(false, json.getJSONObject("fall").has("clipAfterSec"))
        assertEquals(0.0, DetectionRules.fromDetection(json).clipAfterSec, 0.0)
        json.getJSONObject("fall").put("clipAfterSec", 5)
        assertEquals(5.0, DetectionRules.fromDetection(json).clipAfterSec, 0.0)
        listOf<Any>(JSONObject.NULL, "5", -1).forEach { bad ->
            json.getJSONObject("fall").put("clipAfterSec", bad)
            assertThrows("$bad", InvalidDeviceConfigException::class.java) { DetectionRules.fromDetection(json) }
        }
    }
}
