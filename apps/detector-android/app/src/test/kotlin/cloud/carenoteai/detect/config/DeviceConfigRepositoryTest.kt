package cloud.carenoteai.detect.config

import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class DeviceConfigRepositoryTest {
    @Test
    fun `한 번도 받지 못했으면 설정이 없고 current는 실패한다`() {
        val repository = DeviceConfigRepository(MemoryConfigStorage())
        assertNull(repository.currentOrNull())
        assertThrows(InvalidDeviceConfigException::class.java) { repository.current() }
    }

    @Test
    fun `형식이 틀린 응답은 버리고 마지막으로 받은 설정을 그대로 둔다`() {
        val storage = MemoryConfigStorage()
        val repository = DeviceConfigRepository(storage)
        repository.accept(responseText("aaaaaaaaaaaa"))
        assertThrows(InvalidDeviceConfigException::class.java) {
            repository.accept(responseText("bbbbbbbbbbbb") { it.setDetection("fall.hipDropRatio", null) })
        }
        assertEquals("aaaaaaaaaaaa", repository.current().configVersion)
        assertEquals(1, storage.writes)
    }

    @Test
    fun `다시 켜도 파일에 저장한 마지막 설정으로 시작하고 지우면 없어진다`() {
        val file = Files.createTempDirectory("config").resolve("device-config.json").toFile()
        DeviceConfigRepository(FileConfigStorage(file)).accept(responseText("cccccccccccc") { it.setDetection("device.inferenceFps", 5) })

        val restarted = DeviceConfigRepository(FileConfigStorage(file))
        assertEquals("cccccccccccc", restarted.current().configVersion)
        assertEquals(5, restarted.current().device.inferenceFps)

        restarted.clear()
        assertNull(DeviceConfigRepository(FileConfigStorage(file)).currentOrNull())
    }

    @Test
    fun `저장된 응답에 대상자 이름·주소 칸이 없다`() {
        val storage = MemoryConfigStorage()
        DeviceConfigRepository(storage).accept(responseText())
        val text = storage.text!!
        listOf("name", "address", "recipientName", "addressRegion", "deviceToken").forEach { key ->
            assertEquals(key, false, text.contains("\"$key\""))
        }
    }
}
