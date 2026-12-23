package cloud.carenoteai.detect.crash

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ErrorLogTest {
    @get:Rule
    val folder = TemporaryFolder()

    private var now = 1_000L
    private val file by lazy { File(folder.root, "error_log.json") }
    private val log by lazy { ErrorLog(file, "0.1.8") { now } }

    @Test
    fun `종류와 코드 위치만 남기고 메시지는 남기지 않는다`() {
        log.add(IllegalStateException("홍길동 좌표", RuntimeException("비밀")), "main", isFatal = true)
        val record = log.read().single()
        assertTrue(record.isFatal)
        assertEquals("java.lang.IllegalStateException", record.lines.first())
        assertTrue(record.lines.any { it.contains("ErrorLogTest") })
        assertTrue(record.lines.contains("java.lang.RuntimeException"))
        assertFalse(file.readText().contains("홍길동") || file.readText().contains("비밀"))
    }

    @Test
    fun `같은 오류가 이어져도 다른 기록을 밀어내지 않고 새것 다섯 개만 둔다`() {
        log.add(IllegalStateException(), "먼저", isFatal = true)
        val repeated = RuntimeException()
        repeat(20) {
            now += 10_000
            log.add(repeated, "낙상 판정", isFatal = false)
        }
        assertEquals(listOf("낙상 판정", "먼저"), log.read().map { it.place })
        assertEquals(now, log.read().first().atEpochMs)
        val written = file.lastModified()
        now++
        log.add(repeated, "낙상 판정", isFatal = false)
        assertEquals("10초 안의 같은 오류는 다시 쓰지 않음", now - 1, log.read().first().atEpochMs)
        assertEquals(written, file.lastModified())
        repeat(6) { log.add(repeated, "자리 $it", isFatal = false) }
        assertEquals((5 downTo 1).map { "자리 $it" }, log.read().map { it.place })
    }

    @Test
    fun `파일이 깨졌으면 비어 있고 다시 쓸 수 있다`() {
        file.writeText("[{")
        assertTrue(log.read().isEmpty())
        log.add(RuntimeException(), "main", isFatal = true)
        assertEquals(1, log.read().size)
    }
}

class NativeCrashTest {
    private fun field(id: Int, bytes: ByteArray) = byteArrayOf(((id shl 3) or 2).toByte()).let { tag -> if (id < 16) tag else varint((id shl 3) or 2) } + varint(bytes.size) + bytes

    private fun number(id: Int, value: Int) = varint(id shl 3) + varint(value)

    private fun varint(value: Int): ByteArray {
        var rest = value
        val out = mutableListOf<Byte>()
        while (rest >= 0x80) {
            out += ((rest and 0x7F) or 0x80).toByte()
            rest = rest ushr 7
        }
        return (out + rest.toByte()).toByteArray()
    }

    private fun thread(tid: Int, name: String, file: String, function: String) =
        field(16, number(1, tid) + field(2, number(1, tid) + field(2, name.toByteArray()) + field(4, field(4, function.toByteArray()) + field(6, file.toByteArray()))))

    @Test
    fun `종료된 스레드의 코드 위치만 꺼낸다`() {
        val data = number(6, 300) + thread(200, "main", "/system/lib64/libc.so", "poll") + thread(300, "worker", "/data/app/lib/arm64/libmediapipe_tasks_jni.so", "Run")
        assertEquals(listOf("스레드 worker", "  libmediapipe_tasks_jni.so Run"), NativeCrash.linesOf(data.inputStream()))
    }

    @Test
    fun `형식이 다르면 비어 있다`() {
        assertTrue(NativeCrash.linesOf(byteArrayOf(0x7F, 0x01, 0x02).inputStream()).isEmpty())
        assertTrue(NativeCrash.linesOf(ByteArray(0).inputStream()).isEmpty())
    }
}
