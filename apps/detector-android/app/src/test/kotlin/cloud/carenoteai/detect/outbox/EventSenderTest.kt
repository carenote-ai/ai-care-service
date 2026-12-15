package cloud.carenoteai.detect.outbox

import cloud.carenoteai.detect.api.DeviceEventApi
import cloud.carenoteai.detect.api.DeviceEventTransport
import cloud.carenoteai.detect.api.EventSendResult
import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.storage.DeviceCredentials
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.file.Files
import java.util.UUID
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 손으로 돌리는 실행기. 예약한 일과 간격을 남깁니다. */
private class ManualScheduler : EventScheduler {
    val delays = mutableListOf<Long>()
    private val scheduled = ArrayDeque<() -> Unit>()

    override fun execute(task: () -> Unit) = task()

    override fun schedule(delayMs: Long, task: () -> Unit) {
        delays += delayMs
        scheduled.addLast(task)
    }

    fun hasScheduled(): Boolean = scheduled.isNotEmpty()

    fun runNext() = scheduled.removeFirst().invoke()

    override fun shutdown() = Unit
}

private class RecordingListener : EventSender.Listener {
    val accepted = mutableListOf<EventSendResult.Accepted>()
    val rejected = mutableListOf<EventSendResult.Rejected>()
    var revokedCount = 0
    val storeFailures = mutableListOf<Exception>()

    override fun onStoreFailed(event: PendingEvent, error: Exception) {
        storeFailures += error
    }

    override fun onAccepted(event: PendingEvent, result: EventSendResult.Accepted) {
        accepted += result
    }

    override fun onRejected(event: PendingEvent, result: EventSendResult.Rejected) {
        rejected += result
    }

    override fun onTokenRevoked() {
        revokedCount++
    }
}

/**
 * 가짜 서버(06장 3-1의 응답 규칙): 처음 받은 `eventId`면 사건을 만들고 201, 같은 `eventId`면 200과 처음 응답.
 */
private class FakeEventServer(port: Int) {
    val incidents = linkedMapOf<String, String>()
    val requests = mutableListOf<JSONObject>()
    val headers = mutableListOf<Map<String, String?>>()
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", port), 0)

    init {
        server.createContext("/api/v1/devices/") { exchange ->
            val body = JSONObject(exchange.requestBody.readBytes().toString(Charsets.UTF_8))
            synchronized(this) {
                requests += body
                headers += mapOf(
                    "authorization" to exchange.requestHeaders.getFirst("authorization"),
                    "x-app-version" to exchange.requestHeaders.getFirst("x-app-version"),
                    "path" to exchange.requestURI.path,
                )
            }
            val eventId = body.getString("eventId")
            val isNew = eventId !in incidents
            val incidentId = incidents.getOrPut(eventId) { UUID.randomUUID().toString() }
            val text = """{"data":{"incidentId":"$incidentId","merged":false,"incidentMode":true},"meta":{"serverTime":"2026-12-14T00:00:00Z"}}"""
            val bytes = text.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(if (isNew) 201 else 200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
    }

    fun start() = server.start()

    fun stop() = server.stop(0)
}

class EventSenderTest {
    private val dir = Files.createTempDirectory("sender").toFile()
    private val outbox = EventOutbox(dir, memorySealer())
    private val scheduler = ManualScheduler()
    private val listener = RecordingListener()
    private var now = EPOCH_OFFSET_MS + 2_000_000L
    private var server: FakeEventServer? = null

    @After
    fun stopServer() {
        server?.stop()
    }

    private fun sender(transport: DeviceEventTransport, credentials: DeviceCredentials?, box: EventOutbox = outbox) =
        EventSender(box, transport, { credentials }, { now }, scheduler, listener)

    private val creds = DeviceCredentials("http://x", "d", "t")

    @Test
    fun `서버를 끈 채 확정한 낙상은 서버가 켜지면 같은 이벤트 ID로 한 번 들어가 사건이 1건 생긴다`() {
        val port = ServerSocket(0).use { it.localPort }
        val credentials = DeviceCredentials("http://127.0.0.1:$port", "50000000-0000-4000-8000-000000000001", "device.token")
        val sender = sender(DeviceEventApi("1.2.0"), credentials)
        val event = fallEvent(now)

        // 서버가 꺼져 있음: 연결 실패 → 보관함에 남고 1초, 2초, 4초 뒤 다시 보냄
        sender.submit(event)
        repeat(2) {
            now += 1_000L
            scheduler.runNext()
        }
        assertEquals(listOf(1_000L, 2_000L, 4_000L), scheduler.delays)
        assertEquals(1, outbox.count())

        // 서버를 켜고 다음 재전송
        server = FakeEventServer(port).also { it.start() }
        now += 4_000L
        scheduler.runNext()

        val fake = server!!
        assertEquals(1, fake.requests.size)
        assertEquals(listOf(event.eventId), fake.incidents.keys.toList())
        assertEquals(event.eventId, fake.requests.single().getString("eventId"))
        assertEquals("Bearer device.token", fake.headers.single()["authorization"])
        assertEquals("1.2.0", fake.headers.single()["x-app-version"])
        assertEquals("/api/v1/devices/50000000-0000-4000-8000-000000000001/events", fake.headers.single()["path"])
        assertEquals(0, outbox.count())
        assertEquals(listOf(EventSendResult.Accepted(fake.incidents.getValue(event.eventId), true, serverTime = "2026-12-14T00:00:00Z")), listener.accepted)
        assertTrue(!scheduler.hasScheduled())

        // 다시 비워도 더 보내지 않는다.
        sender.flush()
        assertEquals(1, fake.requests.size)
    }

    @Test
    fun `다시 보낼 때 eventId는 같고 sentAt은 그때 시각이다`() {
        val bodies = mutableListOf<JSONObject>()
        var fail = true
        val sender = sender({ _, body ->
            bodies += JSONObject(body)
            if (fail) EventSendResult.RetryLater(503) else EventSendResult.Accepted("i-1", true)
        }, DeviceCredentials("http://x", "d", "t"))
        sender.submit(fallEvent(now))
        fail = false
        now += 1_000L
        scheduler.runNext()
        assertEquals(2, bodies.size)
        assertEquals(bodies[0].getString("eventId"), bodies[1].getString("eventId"))
        assertNotEquals(bodies[0].getString("sentAt"), bodies[1].getString("sentAt"))
        assertEquals(bodies[0].getString("occurredAt"), bodies[1].getString("occurredAt"))
    }

    @Test
    fun `그 밖의 401은 감지를 멈추지 않고 다시 보낸다`() {
        val sender = sender({ _, _ -> DeviceEventApi.classify(401, """{"error":{"code":"UNAUTHORIZED"}}""") }, DeviceCredentials("http://x", "d", "t"))
        sender.submit(fallEvent(now))
        assertEquals(0, listener.revokedCount)
        assertEquals(1, outbox.count())
        assertEquals(listOf(1_000L), scheduler.delays)
    }

    @Test
    fun `폐기된 토큰 응답을 받으면 보관함을 비우고 멈춘다`() {
        val sends = mutableListOf<String>()
        val sender = sender({ _, body ->
            sends += body
            DeviceEventApi.classify(401, """{"error":{"code":"DEVICE_TOKEN_REVOKED"}}""")
        }, DeviceCredentials("http://x", "d", "t"))
        // 앞서 밀린 기록 3건
        repeat(3) { outbox.add(fallEvent(now + it), "d", now + it) }
        sender.submit(fallEvent(now + 10L))
        assertEquals(1, listener.revokedCount)
        assertEquals(1, sends.size)
        assertEquals(0, outbox.count())
        assertTrue(!scheduler.hasScheduled())
        // 멈춘 뒤에는 쌓지도 보내지도 않는다.
        sender.submit(fallEvent(now + 20L))
        assertEquals(1, sends.size)
        assertEquals(0, outbox.count())
    }

    @Test
    fun `설정 받기가 폐기 응답을 받아 부르면 같은 폐기 처리를 한 번만 탄다`() {
        val sends = mutableListOf<String>()
        val sender = sender({ _, body ->
            sends += body
            EventSendResult.RetryLater(null)
        }, creds)
        repeat(2) { outbox.add(fallEvent(now + it), "d", now + it) }
        sender.revokeToken()
        sender.revokeToken()
        assertEquals(1, listener.revokedCount)
        assertEquals(0, outbox.count())
        sender.submit(fallEvent(now + 10L))
        assertEquals(0, sends.size)
        assertEquals(0, outbox.count())
    }

    @Test
    fun `400·409 거부 기록은 지우고 다음 기록을 보낸다`() {
        val responses = ArrayDeque(
            listOf(
                DeviceEventApi.classify(409, """{"error":{"code":"EVENT_TOO_OLD"}}"""),
                DeviceEventApi.classify(201, """{"data":{"incidentId":"i-2","merged":false,"incidentMode":true}}"""),
            ),
        )
        val old = fallEvent(now)
        outbox.add(old, "d", now)
        val sender = sender({ _, _ -> responses.removeFirst() }, DeviceCredentials("http://x", "d", "t"))
        sender.submit(fallEvent(now + 1L))
        assertEquals(listOf(EventSendResult.Rejected(409, "EVENT_TOO_OLD")), listener.rejected)
        assertEquals(listOf(EventSendResult.Accepted("i-2", true)), listener.accepted)
        assertEquals(0, outbox.count())
    }

    @Test
    fun `등록 정보가 없으면 보관함에 남긴다`() {
        val sender = sender({ _, _ -> error("보내면 안 됨") }, null)
        sender.submit(fallEvent(now))
        assertEquals(1, outbox.count())
    }

    @Test
    fun `섀도 기록 같은 쌓지 않는 종류는 한 번만 보내고 결과와 관계없이 버린다`() {
        var sends = 0
        val sender = sender({ _, _ ->
            sends++
            EventSendResult.TokenRevoked
        }, DeviceCredentials("http://x", "d", "t"))
        val shadow = PendingEvent.envelope(
            UUID.randomUUID().toString(), cloud.carenoteai.detect.api.DeviceEventType.SHADOW_FALL_RECORD,
            "2026-12-14T03:12:08Z", CONFIG_VERSION, JSONObject(), now,
        )
        sender.submit(shadow)
        assertEquals(1, sends)
        assertEquals(0, outbox.count())
        assertEquals(0, listener.revokedCount)
        assertTrue(!scheduler.hasScheduled())
    }

    @Test
    fun `보관함에 쓰지 못해도 그 낙상을 한 번 바로 보내고 알린다`() {
        val broken = EventOutbox(dir, object : Sealer {
            override fun seal(plain: ByteArray): ByteArray = throw java.security.KeyStoreException("키 없음")

            override fun open(sealed: ByteArray): ByteArray = throw java.security.KeyStoreException("키 없음")
        })
        val sent = mutableListOf<String>()
        val sender = sender({ _, body ->
            sent += JSONObject(body).getString("eventId")
            EventSendResult.Accepted("i-1", true)
        }, creds, broken)
        val event = fallEvent(now)
        sender.submit(event)
        assertEquals(listOf(event.eventId), sent)
        assertEquals(1, listener.storeFailures.size)
        assertEquals(listOf(EventSendResult.Accepted("i-1", true)), listener.accepted)
    }

    @Test
    fun `서버에 닿았는데 실패한 기록이 있어도 새 낙상은 보낸다`() {
        val stuck = fallEvent(now)
        outbox.add(stuck, "d", now)
        val fresh = fallEvent(now + 1L)
        val sender = sender({ _, body ->
            if (JSONObject(body).getString("eventId") == stuck.eventId) EventSendResult.RetryLater(503) else EventSendResult.Accepted("i-2", true)
        }, creds)
        sender.submit(fresh)
        assertEquals(listOf(EventSendResult.Accepted("i-2", true)), listener.accepted)
        assertEquals(listOf(stuck.eventId), outbox.pending(now, "d").map { it.eventId })
        assertEquals(listOf(1_000L), scheduler.delays)
    }

    @Test
    fun `서버에 닿지 못하면 뒤 기록은 보내지 않고 멈춘다`() {
        var sends = 0
        repeat(2) { outbox.add(fallEvent(now + it), "d", now + it) }
        val sender = sender({ _, _ ->
            sends++
            EventSendResult.RetryLater(null)
        }, creds)
        sender.flush()
        assertEquals(1, sends)
        assertEquals(2, outbox.count())
    }

    @Test
    fun `실패 없이 끝나면 재전송 간격을 처음으로 되돌린다`() {
        val responses = ArrayDeque(
            listOf<EventSendResult>(
                EventSendResult.RetryLater(503),
                EventSendResult.RetryLater(503),
                EventSendResult.Rejected(400, "VALIDATION_FAILED"),
                EventSendResult.RetryLater(503),
            ),
        )
        val sender = sender({ _, _ -> responses.removeFirst() }, creds)
        sender.submit(fallEvent(now))
        scheduler.runNext()
        scheduler.runNext()
        sender.submit(fallEvent(now + 1L))
        assertEquals(listOf(1_000L, 2_000L, 1_000L), scheduler.delays)
    }

    @Test
    fun `다른 등록으로 쌓인 기록은 보내지 않는다`() {
        outbox.add(fallEvent(now), "old-device", now)
        var sends = 0
        val sender = sender({ _, _ ->
            sends++
            EventSendResult.Accepted("i-3", true)
        }, creds)
        sender.flush()
        assertEquals(0, sends)
        assertEquals(0, outbox.count())
    }
}
