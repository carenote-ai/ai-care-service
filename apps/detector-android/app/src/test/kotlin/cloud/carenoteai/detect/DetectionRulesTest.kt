package cloud.carenoteai.detect

import cloud.carenoteai.detect.config.DetectionRules
import cloud.carenoteai.detect.config.InvalidDeviceConfigException
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class DetectionRulesTest {
    private fun buildDefault() = JSONObject(File(System.getProperty("detector.defaultConfigPath")!!).readText())

    private val keys = Regex("const val KEY_\\w+ = \"(\\w+)\\.(\\w+)\"")
        .findAll(File("src/main/kotlin/cloud/carenoteai/detect/config/DetectionRules.kt").readText())
        .map { it.groupValues[1] to it.groupValues[2] }.toList()

    @Test
    fun `빌드 때 config detection yaml에서 만든 기본 설정 자원을 읽는다`() {
        val json = buildDefault()
        val rules = DetectionRules.fromBuildDefault(json.toString())
        // 값 자체는 config/detection.yaml이 원본이라 시험에 적지 않습니다.
        assertEquals(json.getJSONObject("posture").getDouble("vote_window_sec"), rules.voteWindowSec, 0.0)
        assertEquals(json.getJSONObject("alert").getDouble("still_confirm_sec"), rules.stillConfirmSec, 0.0)
        // 앱이 읽는 키만 들어 있습니다.
        val inJson = listOf("lying", "posture", "fall", "alert").flatMap { s -> json.getJSONObject(s).keys().asSequence().toList().map { s to it } }
        assertEquals(keys.toSet(), inJson.toSet())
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
                val json = buildDefault().also { breakIt(it.getJSONObject(section), key) }
                assertThrows("$section.$key", InvalidDeviceConfigException::class.java) { DetectionRules.fromBuildDefault(json.toString()) }
            }
        }
        assertThrows(InvalidDeviceConfigException::class.java) { DetectionRules.fromBuildDefault("not json") }
    }

    @Test
    fun `점수 임계값만 비어 있어도 된다`() {
        val json = buildDefault()
        json.getJSONObject("fall").put("score_threshold", JSONObject.NULL)
        assertNull(DetectionRules.fromBuildDefault(json.toString()).scoreThreshold)
        json.getJSONObject("fall").put("clip_before_sec", JSONObject.NULL)
        assertThrows(InvalidDeviceConfigException::class.java) { DetectionRules.fromBuildDefault(json.toString()) }
    }
}
