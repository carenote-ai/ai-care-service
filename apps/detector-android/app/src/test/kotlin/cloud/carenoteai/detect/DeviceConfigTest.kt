package cloud.carenoteai.detect

import cloud.carenoteai.detect.config.DeviceConfig
import cloud.carenoteai.detect.config.InvalidDeviceConfigException
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class DeviceConfigTest {
    @Test
    fun `빌드 때 만든 기본 설정 자원을 읽는다 - config detection yaml의 common device`() {
        val path = System.getProperty("detector.defaultConfigPath") ?: error("app/build.gradle.kts가 경로를 넘겨야 합니다.")
        val config = DeviceConfig.fromBuildDefault(File(path).readText())
        assertEquals(DeviceConfig.Source.BUILD_DEFAULT, config.source)
        // 값 자체는 config/detection.yaml이 원본이라 시험에 적지 않습니다. 양수인지만 fromBuildDefault가 확인합니다.
    }

    @Test
    fun `값을 그대로 읽는다`() {
        val config = DeviceConfig.fromBuildDefault("""{"device":{"inference_fps":7,"config_poll_min":3}}""")
        assertEquals(7, config.inferenceFps)
        assertEquals(3, config.configPollMin)
    }

    @Test
    fun `키가 없으면 기본값을 쓰지 않고 실패한다`() {
        assertThrows(InvalidDeviceConfigException::class.java) {
            DeviceConfig.fromBuildDefault("""{"device":{"inference_fps":7}}""")
        }
        assertThrows(InvalidDeviceConfigException::class.java) {
            DeviceConfig.fromBuildDefault("""{"device":{"inference_fps":null,"config_poll_min":3}}""")
        }
    }

    @Test
    fun `device 절이 없거나 JSON이 아니면 실패한다`() {
        assertThrows(InvalidDeviceConfigException::class.java) { DeviceConfig.fromBuildDefault("""{}""") }
        assertThrows(InvalidDeviceConfigException::class.java) { DeviceConfig.fromBuildDefault("not json") }
    }

    @Test
    fun `양의 정수가 아니면 실패한다`() {
        listOf("0", "-1", "1.5", "\"15\"").forEach { value ->
            assertThrows(InvalidDeviceConfigException::class.java) {
                DeviceConfig.fromBuildDefault("""{"device":{"inference_fps":$value,"config_poll_min":3}}""")
            }
        }
    }
}
