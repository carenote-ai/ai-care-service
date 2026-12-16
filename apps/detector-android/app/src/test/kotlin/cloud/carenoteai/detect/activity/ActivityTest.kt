package cloud.carenoteai.detect.activity

import cloud.carenoteai.detect.api.DeviceEventType
import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.outbox.CONFIG_VERSION
import cloud.carenoteai.detect.outbox.DEVICE_ID
import cloud.carenoteai.detect.outbox.EventOutbox
import cloud.carenoteai.detect.outbox.EventScheduler
import cloud.carenoteai.detect.outbox.memorySealer
import java.io.File
import java.time.Instant
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

private val HOUR = Instant.parse("2026-12-16T03:00:00Z").toEpochMilli()
private const val FRAME_MS = 100L

private object Direct : EventScheduler {
    override fun execute(task: () -> Unit) = task()

    override fun schedule(delayMs: Long, task: () -> Unit) = Unit

    override fun shutdown() = Unit
}

/** [fromMs]부터 [seconds]초 동안 0.1초마다 프레임을 넣습니다. */
private fun ActivityAccumulator.feed(fromMs: Long, seconds: Int, posture: Posture, isPersonSeen: Boolean = true, isMoved: Boolean = false) {
    for (at in fromMs..fromMs + seconds * 1_000L step FRAME_MS) onFrame(at, posture, isPersonSeen, isMoved, 0)
}

private fun bucket(payload: JSONObject, index: Int): JSONObject = payload.getJSONArray("buckets").getJSONObject(index)

class ActivityTest {
    @get:Rule
    val folder = TemporaryFolder()

    @Test
    fun `자세별 시간과 화면에 없음을 1분 칸에 나눠 담는다`() {
        val accumulator = ActivityAccumulator()
        accumulator.feed(HOUR, 20, Posture.STANDING, isMoved = true)
        accumulator.feed(HOUR + 20_100, 30, Posture.SITTING)
        accumulator.feed(HOUR + 60_000, 10, Posture.UNKNOWN, isPersonSeen = false)

        val payload = accumulator.snapshot()!!.toPayload()

        assertEquals(60, payload.getJSONArray("buckets").length())
        assertEquals(20, bucket(payload, 0).getInt("standingSec"))
        assertEquals(30, bucket(payload, 0).getInt("sittingSec"))
        assertEquals(10, bucket(payload, 1).getInt("absentSec"))
        assertEquals(21.0 / 60, bucket(payload, 0).getDouble("activityIndex"), 1e-9)
        assertEquals(0, bucket(payload, 2).getInt("standingSec"))
    }

    @Test
    fun `사람은 보이는데 자세를 모르는 시간은 어느 칸에도 넣지 않는다`() {
        val accumulator = ActivityAccumulator()
        accumulator.feed(HOUR, 10, Posture.UNKNOWN)

        val first = bucket(accumulator.snapshot()!!.toPayload(), 0)

        assertEquals(0, listOf("standingSec", "sittingSec", "lyingSec", "absentSec").sumOf { first.getInt(it) })
    }

    @Test
    fun `프레임이 1초보다 오래 끊긴 시간은 세지 않는다`() {
        val accumulator = ActivityAccumulator()
        accumulator.onFrame(HOUR, Posture.LYING, true, false, 0)
        accumulator.onFrame(HOUR + 30_000, Posture.LYING, true, false, 0)

        assertEquals(0, bucket(accumulator.snapshot()!!.toPayload(), 0).getInt("lyingSec"))
    }

    @Test
    fun `꽉 찬 1분은 반올림해도 합이 60초를 넘지 않는다`() {
        val minute = ActivityMinute(standingMs = 14_500, sittingMs = 15_500, lyingMs = 14_500, absentMs = 15_500)
        val payload = ActivityHour(HOUR, List(60) { minute }, 0).toPayload()

        val first = bucket(payload, 0)

        assertEquals(60, listOf("standingSec", "sittingSec", "lyingSec", "absentSec").sumOf { first.getInt(it) })
    }

    @Test
    fun `묶음에 좌표와 영상이 없다`() {
        val payload = ActivityHour(HOUR, List(60) { ActivityMinute() }, 2).toPayload()

        assertEquals(setOf("hourStart", "buckets", "cancelledFallCandidates"), payload.keys().asSequence().toSet())
        assertEquals(
            setOf("standingSec", "sittingSec", "lyingSec", "absentSec", "activityIndex"),
            bucket(payload, 0).keys().asSequence().toSet(),
        )
    }

    @Test
    fun `취소 수는 판정기가 새로 만들어져도 이어서 센다`() {
        val accumulator = ActivityAccumulator()
        accumulator.onFrame(HOUR, Posture.SITTING, true, false, 2)
        accumulator.onFrame(HOUR + FRAME_MS, Posture.SITTING, true, false, 0)
        accumulator.onFrame(HOUR + 2 * FRAME_MS, Posture.SITTING, true, false, 1)

        assertEquals(3, accumulator.snapshot()!!.cancelledFallCandidates)
    }

    @Test
    fun `시각이 끝나야 묶음을 넘기고 그 전에는 넘기지 않는다`() {
        val sent = mutableListOf<PendingEvent>()
        val recorder = recorder(sent)
        recorder.onFrame(HOUR, Posture.STANDING, true, false, 0)
        recorder.tick(HOUR + 3_599_999)
        assertTrue(sent.isEmpty())

        recorder.tick(HOUR + 3_600_000)
        recorder.tick(HOUR + 3_700_000)

        val body = JSONObject(sent.single().body)
        assertEquals(DeviceEventType.ACTIVITY_BATCH.name, body.getString("type"))
        assertEquals("2026-12-16T03:00:00Z", body.getString("occurredAt"))
        assertEquals(CONFIG_VERSION, body.getString("configVersion"))
        assertEquals("2026-12-16T03:00:00Z", body.getJSONObject("payload").getString("hourStart"))
    }

    @Test
    fun `서비스가 다시 켜져도 모으던 시각의 앞부분을 이어 간다`() {
        val sent = mutableListOf<PendingEvent>()
        val first = recorder(sent)
        for (at in HOUR..HOUR + 10_000 step FRAME_MS) first.onFrame(at, Posture.LYING, true, false, 0)
        first.shutdown()

        val second = recorder(sent)
        second.start()
        second.tick(HOUR + 3_600_000)

        assertEquals(10, bucket(JSONObject(sent.single().body).getJSONObject("payload"), 0).getInt("lyingSec"))
        assertFalse(File(folder.root, "current").exists())
    }

    @Test
    fun `다른 기기 등록이 남긴 묶음은 버린다`() {
        val sealer = memorySealer()
        val store = ActivityStore(File(folder.root, "current"), sealer)
        store.save(ActivityHour(HOUR, List(60) { ActivityMinute() }, 0), DEVICE_ID)

        assertNull(store.load("50000000-0000-4000-8000-000000000002"))
        assertNull(store.load(DEVICE_ID))
    }

    @Test
    fun `보관함은 끝난 지 24시간이 지난 묶음을 지운다`() {
        val outbox = EventOutbox(folder.newFolder("outbox"), memorySealer(), 24)
        val hour = ActivityHour(HOUR, List(60) { ActivityMinute() }, 0)
        outbox.add(PendingEvent.activityBatch(hour, CONFIG_VERSION), DEVICE_ID, hour.hourEndEpochMs)

        assertEquals(1, outbox.pending(hour.hourEndEpochMs + 24 * 3_600_000L, DEVICE_ID).size)
        assertTrue(outbox.pending(hour.hourEndEpochMs + 24 * 3_600_000L + 1, DEVICE_ID).isEmpty())
    }

    @Test
    fun `버린 뒤에는 저장한 것이 남지 않고 다시 쓰지 않는다`() {
        val sent = mutableListOf<PendingEvent>()
        val recorder = recorder(sent)
        recorder.onFrame(HOUR, Posture.LYING, true, false, 0)
        assertTrue(File(folder.root, "current").exists())

        recorder.discard()
        recorder.onFrame(HOUR + 60_000, Posture.LYING, true, false, 0)

        assertFalse(File(folder.root, "current").exists())
    }

    @Test
    fun `기기 시계가 빨라도 서버 시각으로 시각이 끝나야 보낸다`() {
        val sent = mutableListOf<PendingEvent>()
        val recorder = recorder(sent, toServerMs = { it - 60_000 })
        recorder.onFrame(HOUR + 60_000, Posture.STANDING, true, false, 0)

        recorder.tick(HOUR + 3_600_000)
        assertTrue(sent.isEmpty())

        recorder.tick(HOUR + 3_660_000)
        assertEquals("2026-12-16T03:00:00Z", JSONObject(sent.single().body).getJSONObject("payload").getString("hourStart"))
    }

    @Test
    fun `시계가 같은 분 안에서 뒤로 가도 한 분의 합이 60초를 넘지 않는다`() {
        val accumulator = ActivityAccumulator()
        accumulator.feed(HOUR, 59, Posture.LYING)
        accumulator.feed(HOUR + 10_000, 30, Posture.SITTING)

        val first = bucket(accumulator.snapshot()!!.toPayload(), 0)

        assertEquals(60, listOf("standingSec", "sittingSec", "lyingSec", "absentSec").sumOf { first.getInt(it) })
    }

    @Test
    fun `버리기 전에 줄에 든 저장 일이 버린 뒤에 돌아도 쓰지 않는다`() {
        val queued = mutableListOf<() -> Unit>()
        val recorder = recorder(mutableListOf(), scheduler = object : EventScheduler {
            override fun execute(task: () -> Unit) {
                queued += task
            }

            override fun schedule(delayMs: Long, task: () -> Unit) = Unit

            override fun shutdown() = Unit
        })
        recorder.onFrame(HOUR, Posture.LYING, true, false, 0)

        recorder.discard()
        queued.forEach { it() }

        assertFalse(File(folder.root, "current").exists())
    }

    private val sealer = memorySealer()

    private fun recorder(
        sent: MutableList<PendingEvent>,
        scheduler: EventScheduler = Direct,
        toServerMs: (Long) -> Long = { it },
    ) = ActivityRecorder(
        store = ActivityStore(File(folder.root, "current"), sealer),
        scheduler = scheduler,
        toServerMs = toServerMs,
        deviceId = DEVICE_ID,
        configVersion = { CONFIG_VERSION },
        submit = { sent += it },
    )
}
