package cloud.carenoteai.detect.outbox

import cloud.carenoteai.detect.api.DeviceEventType
import cloud.carenoteai.detect.api.PendingEvent
import java.io.File
import java.nio.file.Files
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EventOutboxTest {
    private val dir: File = Files.createTempDirectory("outbox").toFile()
    private val outbox = EventOutbox(dir, memorySealer())
    private val start = EPOCH_OFFSET_MS + 2_000_000L

    @Test
    fun `21건이 밀리면 가장 오래된 1건을 지우고 20건만 남긴다`() {
        val events = (0 until 21).map { fallEvent(start + it * 1_000L) }
        events.forEach { outbox.add(it, DEVICE_ID, it.createdAtEpochMs) }
        val pending = outbox.pending(start + 21_000L, DEVICE_ID)
        assertEquals(20, pending.size)
        assertEquals(events.drop(1).map { it.eventId }, pending.map { it.eventId })
        assertEquals(20, outbox.count())
    }

    @Test
    fun `24시간이 지난 기록은 지운다`() {
        val old = fallEvent(start)
        val fresh = fallEvent(start + 60_000L)
        outbox.add(old, DEVICE_ID, start)
        outbox.add(fresh, DEVICE_ID, start + 60_000L)
        val pending = outbox.pending(start + OutboxPolicy.MAX_AGE_MS + 1L, DEVICE_ID)
        assertEquals(listOf(fresh.eventId), pending.map { it.eventId })
        assertEquals(1, outbox.count())
    }

    @Test
    fun `보관함 파일은 암호화되어 평문이 보이지 않는다`() {
        val event = fallEvent(start)
        outbox.add(event, DEVICE_ID, start)
        val files = dir.listFiles()!!.filter { it.isFile }
        assertEquals(1, files.size)
        val raw = String(files.single().readBytes(), Charsets.ISO_8859_1)
        listOf(event.eventId, "FALL_DETECTED", "eventId", "payload", "clip", "hipDropSpeed", CONFIG_VERSION).forEach {
            assertFalse("평문이 보임: $it", raw.contains(it))
        }
        // 다시 열면 같은 내용이다.
        assertEquals(event, outbox.pending(start, DEVICE_ID).single())
    }

    @Test
    fun `다른 키로 열 수 없는 기록은 지운다`() {
        outbox.add(fallEvent(start), DEVICE_ID, start)
        val other = EventOutbox(dir, memorySealer())
        assertTrue(other.pending(start, DEVICE_ID).isEmpty())
        assertEquals(0, other.count())
    }

    @Test
    fun `같은 이벤트는 한 번만 쌓이고 지우면 사라진다`() {
        val event = fallEvent(start)
        outbox.add(event, DEVICE_ID, start)
        outbox.add(event, DEVICE_ID, start)
        assertEquals(1, outbox.count())
        outbox.remove(event.eventId)
        assertEquals(0, outbox.count())
    }

    @Test
    fun `다른 등록이나 등록 없이 쌓인 기록은 보내지 않고 지운다`() {
        val mine = fallEvent(start)
        outbox.add(fallEvent(start), "60000000-0000-4000-8000-000000000009", start)
        outbox.add(fallEvent(start + 1L), null, start + 1L)
        outbox.add(mine, DEVICE_ID, start + 2L)
        assertEquals(listOf(mine.eventId), outbox.pending(start + 3L, DEVICE_ID).map { it.eventId })
        assertEquals(1, outbox.count())
    }

    @Test(expected = IllegalArgumentException::class)
    fun `heartbeat는 보관함에 쌓지 않는다`() {
        val heartbeat = PendingEvent.envelope(
            "11111111-1111-4111-8111-111111111111", DeviceEventType.HEARTBEAT, "2026-12-14T00:00:00Z", CONFIG_VERSION, JSONObject(), start,
        )
        outbox.add(heartbeat, DEVICE_ID, start)
    }
}
