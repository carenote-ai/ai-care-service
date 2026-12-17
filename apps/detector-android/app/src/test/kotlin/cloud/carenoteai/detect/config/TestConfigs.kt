package cloud.carenoteai.detect.config

import java.io.File
import org.json.JSONObject

/** contracts `DeviceConfigResponse`(PR #625)와 같은 모양의 시험용 응답(src/test/resources/device-config-response.json). 앱은 contracts를 직접 가져오지 않습니다. */
fun contractResponse(): JSONObject =
    JSONObject(checkNotNull(object {}.javaClass.getResource("/device-config-response.json")) { "시험 자원이 없습니다." }.readText())

/** config/detection.yaml common + `profiles.operation`에서 만든 감지 값(`detection` 모양). app/build.gradle.kts `generateTestDetectionConfig`가 만듭니다. */
fun yamlDetection(): JSONObject =
    JSONObject(File(checkNotNull(System.getProperty("detector.yamlDetectionPath")) { "app/build.gradle.kts가 경로를 넘겨야 합니다." }).readText())
        .getJSONObject("detection")

/** 시험용 응답에서 [version]과 `detection`의 `절.키` 값을 바꾼 본문 */
fun responseText(version: String = "3f9c0a1b7d2e", edit: (JSONObject) -> Unit = {}): String {
    val root = contractResponse()
    val data = root.getJSONObject("data")
    data.put("configVersion", version)
    edit(data)
    return root.toString()
}

/** `detection`의 `절.키`를 [value]로 바꿉니다. [value]가 `null`이면 키를 지웁니다. */
fun JSONObject.setDetection(key: String, value: Any?) {
    val section = getJSONObject("detection").getJSONObject(key.substringBefore('.'))
    if (value == null) section.remove(key.substringAfter('.')) else section.put(key.substringAfter('.'), value)
}

class MemoryConfigStorage : ConfigStorage {
    var text: String? = null
    var writes = 0

    override fun read(): String? = text

    override fun write(text: String) {
        this.text = text
        writes++
    }

    override fun clear() {
        text = null
    }
}
