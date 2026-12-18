package cloud.carenoteai.detect.realtime

import cloud.carenoteai.detect.api.DeviceStateTransport
import cloud.carenoteai.detect.api.PostureSummary
import cloud.carenoteai.detect.api.PostureSummaryReport
import cloud.carenoteai.detect.api.StateFetchResult
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.outbox.EventScheduler
import cloud.carenoteai.detect.pose.Landmark
import cloud.carenoteai.detect.storage.DeviceCredentials
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val INCIDENT = "10000000-0000-4000-8000-000000000001"
private const val OTHER_INCIDENT = "10000000-0000-4000-8000-000000000002"
private const val REQUEST = "20000000-0000-4000-8000-000000000001"
private const val NEXT_REQUEST = "20000000-0000-4000-8000-000000000002"
private const val DEVICE = "50000000-0000-4000-8000-000000000001"
private const val JOINTS = 33
private const val MINUTE_MS = 60_000L

private class ManualScheduler : EventScheduler {
    val delays = mutableListOf<Long>()
    private val scheduled = ArrayDeque<() -> Unit>()

    override fun execute(task: () -> Unit) = task()

    override fun schedule(delayMs: Long, task: () -> Unit) {
        delays += delayMs
        scheduled.addLast(task)
    }

    fun runNext() = scheduled.removeFirst().invoke()

    override fun shutdown() = Unit
}

private fun body() = List(JOINTS) { Landmark(0.5f, 0.5f, 0f, 0.9f) }

class IncidentModeTest {
    private val changes = mutableListOf<String?>()
    private val mode = IncidentMode { changes += it }

    private fun frame() = mode.nextFrame(DEVICE, Posture.LYING, body(), JOINTS)

    @Test
    fun `사건 모드가 아니면 프레임을 만들지 않고, 시작하면 사건 ID로 만든다`() {
        assertNull(frame())
        mode.start(INCIDENT, 0L)
        val sent = frame()!!
        assertEquals(INCIDENT, sent.incidentId)
        assertEquals(DEVICE, sent.deviceId)
        assertEquals(JOINTS, sent.landmarks!!.size)
        assertNull(sent.recheckRequestId)
        assertEquals(0, sent.seq)
        assertEquals(listOf<String?>(INCIDENT), changes)
    }

    @Test
    fun `같은 사건으로 다시 시작해도 알리지 않는다`() {
        mode.start(INCIDENT, 0L)
        mode.start(INCIDENT, 1L)
        assertEquals(listOf<String?>(INCIDENT), changes)
    }

    @Test
    fun `사람이 없으면 좌표 없이 보낸다`() {
        mode.start(INCIDENT, 0L)
        assertNull(mode.nextFrame(DEVICE, Posture.UNKNOWN, emptyList(), JOINTS)!!.landmarks)
    }

    @Test
    fun `INCIDENT_MODE_STOP을 받으면 멈추고, 다른 사건의 멈춤은 무시한다`() {
        mode.start(INCIDENT, 0L)
        mode.stop(OTHER_INCIDENT)
        assertTrue(mode.isActive)
        mode.stop(INCIDENT)
        assertFalse(mode.isActive)
        assertNull(frame())
        assertEquals(listOf(INCIDENT, null), changes)
    }

    @Test
    fun `재확인 요청을 받으면 요청 번호를 싣고 순번을 1부터 늘린다`() {
        mode.start(INCIDENT, 0L)
        mode.onRecheckRequest(INCIDENT, REQUEST, 0L)
        assertEquals(listOf(1, 2, 3), (1..3).map { frame()!!.seq })
        assertEquals(REQUEST, frame()!!.recheckRequestId)
    }

    @Test
    fun `새 재확인 요청이면 순번을 처음부터 다시 센다`() {
        mode.onRecheckRequest(INCIDENT, REQUEST, 0L)
        frame()
        frame()
        mode.onRecheckRequest(INCIDENT, NEXT_REQUEST, 0L)
        val sent = frame()!!
        assertEquals(NEXT_REQUEST, sent.recheckRequestId)
        assertEquals(1, sent.seq)
    }

    @Test
    fun `같은 재확인 요청을 다시 받으면 순번을 이어 간다`() {
        mode.onRecheckRequest(INCIDENT, REQUEST, 0L)
        frame()
        mode.onRecheckRequest(INCIDENT, REQUEST, 0L)
        assertEquals(2, frame()!!.seq)
    }

    @Test
    fun `사건 모드가 아닐 때 재확인 요청을 받으면 그 사건으로 시작한다`() {
        mode.onRecheckRequest(INCIDENT, REQUEST, 0L)
        assertEquals(INCIDENT, mode.currentIncidentId)
        assertEquals(listOf<String?>(INCIDENT), changes)
    }

    @Test
    fun `상태 조회가 유지하지 말라면 멈추고, 유지하라면 그 사건으로 시작한다`() {
        mode.onState(DeviceState(isIncidentMode = true, incidentId = INCIDENT, recheckRequestId = REQUEST), 0L)
        assertEquals(INCIDENT, mode.currentIncidentId)
        assertEquals(REQUEST, frame()!!.recheckRequestId)
        mode.onState(DeviceState(isIncidentMode = false, incidentId = null, recheckRequestId = null), 0L)
        assertFalse(mode.isActive)
        assertEquals(listOf(INCIDENT, null), changes)
    }

    @Test
    fun `서버에 30분 동안 닿지 않으면 사건 모드를 멈춘다`() {
        val limit = 30 * MINUTE_MS
        mode.start(INCIDENT, 0L)
        assertFalse(mode.stopIfUnreachable(limit - 1, limit))
        assertTrue(mode.isActive)
        assertTrue(mode.stopIfUnreachable(limit, limit))
        assertFalse(mode.isActive)
    }

    @Test
    fun `서버에서 무엇이든 받으면 닿지 않은 시간을 다시 잰다`() {
        val limit = 30 * MINUTE_MS
        mode.start(INCIDENT, 0L)
        mode.onServerContact(20 * MINUTE_MS)
        assertFalse(mode.stopIfUnreachable(limit, limit))
        assertTrue(mode.stopIfUnreachable(50 * MINUTE_MS, limit))
    }
}

class PostureSummaryTest {
    private val mode = IncidentMode { }

    /** 분석 스레드가 좌표 전송과 따로 자세를 기록하는 길(`DetectionService.streamFrame`). 좌표를 보내지 않아도(WebSocket 끊김) 요약이 만들어져야 합니다. */
    private fun posture(p: Posture, nowMs: Long) = mode.recordPosture(p, nowMs)

    @Test
    fun `사건 모드가 아니면 자세 요약을 만들지 않고, 자세를 기록하지도 않는다`() {
        assertNull(mode.nextSummary(0L, 10_000L))
        mode.recordPosture(Posture.LYING, 0L)
        mode.start(INCIDENT, 0L)
        assertEquals(PostureSummary.NOT_VISIBLE, mode.nextSummary(1L, 10_000L)!!.posture)
    }

    @Test
    fun `좌표를 한 번도 보내지 않아도(WebSocket 끊김) 기록한 자세가 요약이 된다`() {
        mode.start(INCIDENT, 0L)
        posture(Posture.LYING, 100L)
        assertEquals(PostureSummary.LYING, mode.nextSummary(200L, 10_000L)!!.posture)
    }

    @Test
    fun `마지막 자세를 요약으로 바꾼다 누움, 앉음과 섬은 한 값, 모름은 사람 안 보임`() {
        mode.start(INCIDENT, 0L)
        posture(Posture.LYING, 1_000L)
        assertEquals(PostureSummary.LYING, mode.nextSummary(2_000L, 10_000L)!!.posture)
        posture(Posture.SITTING, 3_000L)
        assertEquals(PostureSummary.SIT_OR_STAND, mode.nextSummary(4_000L, 10_000L)!!.posture)
        posture(Posture.STANDING, 5_000L)
        assertEquals(PostureSummary.SIT_OR_STAND, mode.nextSummary(6_000L, 10_000L)!!.posture)
        posture(Posture.UNKNOWN, 7_000L)
        assertEquals(PostureSummary.NOT_VISIBLE, mode.nextSummary(8_000L, 10_000L)!!.posture)
    }

    @Test
    fun `자세를 받은 지 오래됐거나 한 번도 없으면 사람 안 보임이다`() {
        mode.start(INCIDENT, 0L)
        assertEquals(PostureSummary.NOT_VISIBLE, mode.nextSummary(1_000L, 10_000L)!!.posture)
        posture(Posture.LYING, 1_000L)
        assertEquals(PostureSummary.NOT_VISIBLE, mode.nextSummary(11_001L, 10_000L)!!.posture)
    }

    @Test
    fun `재확인 중이 아니면 요청 번호는 null, 순번은 0이다`() {
        mode.start(INCIDENT, 0L)
        posture(Posture.LYING, 0L)
        assertEquals(PostureSummaryReport(PostureSummary.LYING, null, 0), mode.nextSummary(1L, 10_000L))
    }

    @Test
    fun `재확인 중이면 좌표와 같은 순번을 이어 센다`() {
        mode.onRecheckRequest(INCIDENT, REQUEST, 0L)
        assertEquals(1, mode.nextFrame(DEVICE, Posture.LYING, body(), JOINTS)!!.seq)
        posture(Posture.LYING, 100L)
        val summary = mode.nextSummary(200L, 10_000L)!!
        assertEquals(REQUEST, summary.recheckRequestId)
        assertEquals(2, summary.seq)
        assertEquals(3, mode.nextFrame(DEVICE, Posture.LYING, body(), JOINTS)!!.seq)
        // 새 요청을 받으면 처음부터 다시 센다.
        mode.onRecheckRequest(INCIDENT, NEXT_REQUEST, 400L)
        assertEquals(1, mode.nextSummary(500L, 10_000L)!!.seq)
    }
}

class StatePollerTest {
    private val creds = DeviceCredentials("https://example.test", DEVICE, "token")
    private val timing = StatePollTiming(pollSec = 60, pollIncidentSec = 30, unreachableStopMin = 30)
    private val scheduler = ManualScheduler()
    private var now = 0L
    private val results = ArrayDeque<StateFetchResult>()
    private var calls = 0
    private var revoked = 0
    private val mode = IncidentMode { }
    private val transport = DeviceStateTransport {
        calls++
        results.removeFirstOrNull() ?: StateFetchResult.Failed(null)
    }
    private val poller = StatePoller(transport, { creds }, { timing }, mode, { now }, scheduler) { revoked++ }

    private fun incident(id: String?) = StateFetchResult.Received(DeviceState(id != null, id, null))

    @Test
    fun `평소에는 60초, 사건 모드에서는 30초마다 부른다`() {
        results += incident(null)
        poller.start()
        assertEquals(listOf(60_000L), scheduler.delays)
        results += incident(INCIDENT)
        scheduler.runNext()
        assertTrue(mode.isActive)
        assertEquals(listOf(60_000L, 30_000L), scheduler.delays)
        assertEquals(2, calls)
    }

    @Test
    fun `상태 조회가 유지하지 말라면 좌표 전송이 멈춘다`() {
        mode.start(INCIDENT, 0L)
        results += incident(null)
        poller.start()
        assertFalse(mode.isActive)
        assertNull(mode.nextFrame(DEVICE, Posture.LYING, body(), JOINTS))
    }

    @Test
    fun `시계를 당겨 서버에 30분 닿지 않으면 사건 모드가 멈춘다`() {
        results += incident(INCIDENT)
        poller.start()
        assertTrue(mode.isActive)
        // 그 뒤로는 연결 실패와 5xx만 옵니다.
        results += StateFetchResult.Failed(503)
        now = 29 * MINUTE_MS
        scheduler.runNext()
        assertTrue(mode.isActive)
        now = 30 * MINUTE_MS
        scheduler.runNext()
        assertFalse(mode.isActive)
    }

    @Test
    fun `CHECK_STATE로 바로 부르면 지시를 받아 와 사건 모드를 시작하고 앞 예약은 할 일 없이 끝난다`() {
        results += incident(null)
        poller.start()
        results += incident(INCIDENT)
        poller.pollNow()
        assertTrue(mode.isActive)
        assertEquals(2, calls)
        scheduler.runNext() // 첫 예약(60초): 새 조회가 끼어들어 아무것도 하지 않음
        assertEquals(2, calls)
        scheduler.runNext() // 두 번째 예약(30초)
        assertEquals(3, calls)
    }

    @Test
    fun `토큰이 폐기되면 멈추고 알린다`() {
        results += StateFetchResult.TokenRevoked
        poller.start()
        assertEquals(1, revoked)
        assertTrue(scheduler.delays.isEmpty())
    }

    @Test
    fun `설정을 받기 전에는 부르지 않는다`() {
        val waiting = StatePoller(transport, { creds }, { null }, mode, { now }, scheduler) { }
        waiting.start()
        assertEquals(0, calls)
        assertTrue(scheduler.delays.isEmpty())
    }

    // ── 자세 요약 (F-ESC-11, #177) ──
    private val sentSummaries = mutableListOf<PostureSummaryReport?>()
    private val summaryTransport = object : DeviceStateTransport {
        override fun fetch(credentials: DeviceCredentials): StateFetchResult = fetch(credentials, null)

        override fun fetch(credentials: DeviceCredentials, summary: PostureSummaryReport?): StateFetchResult {
            sentSummaries += summary
            return results.removeFirstOrNull() ?: StateFetchResult.Failed(null)
        }
    }
    private val summaryPoller = StatePoller(summaryTransport, { creds }, { timing }, mode, { now }, scheduler) { revoked++ }

    @Test
    fun `사건 모드에서는 상태 조회에 자세 요약을 싣고, 평소에는 싣지 않는다`() {
        results += incident(null)
        summaryPoller.start()
        assertEquals(listOf<PostureSummaryReport?>(null), sentSummaries)
        mode.start(INCIDENT, 0L)
        mode.recordPosture(Posture.LYING, 0L)
        results += incident(INCIDENT)
        scheduler.runNext()
        assertEquals(PostureSummary.LYING, sentSummaries.last()!!.posture)
    }

    @Test
    fun `재확인 중 요청 번호가 틀려 409로 거부되면 새 번호를 받아 와 처음 순번으로 한 번 더 보낸다`() {
        mode.onRecheckRequest(INCIDENT, REQUEST, 0L)
        mode.recordPosture(Posture.LYING, 0L)
        results += StateFetchResult.Rejected
        results += StateFetchResult.Received(DeviceState(true, INCIDENT, NEXT_REQUEST))
        results += StateFetchResult.Received(DeviceState(true, INCIDENT, NEXT_REQUEST))
        summaryPoller.start()
        // 거부된 호출, 요약 없이 번호를 받아 오는 호출, 새 번호와 순번 1로 다시 보낸 호출
        assertEquals(3, sentSummaries.size)
        assertEquals(REQUEST, sentSummaries[0]!!.recheckRequestId)
        assertNull(sentSummaries[1])
        assertEquals(NEXT_REQUEST, sentSummaries[2]!!.recheckRequestId)
        assertEquals(1, sentSummaries[2]!!.seq)
        assertTrue(mode.isActive)
    }

    @Test
    fun `요청 번호 없이 보낸 요약에 서버가 번호를 알려 주면 그 번호로 한 번 더 보낸다`() {
        mode.start(INCIDENT, 0L)
        mode.recordPosture(Posture.LYING, 0L)
        results += StateFetchResult.Received(DeviceState(true, INCIDENT, REQUEST))
        results += StateFetchResult.Received(DeviceState(true, INCIDENT, REQUEST))
        summaryPoller.start()
        assertEquals(2, sentSummaries.size)
        assertNull(sentSummaries[0]!!.recheckRequestId)
        assertEquals(REQUEST, sentSummaries[1]!!.recheckRequestId)
    }

    @Test
    fun `거부된 응답도 서버에 닿은 것으로 센다`() {
        mode.start(INCIDENT, 0L)
        results += StateFetchResult.Rejected
        results += StateFetchResult.Rejected
        results += StateFetchResult.Rejected
        now = 29 * MINUTE_MS
        summaryPoller.start()
        now = 31 * MINUTE_MS
        summaryPoller.pollNow()
        assertTrue(mode.isActive)
    }
}
