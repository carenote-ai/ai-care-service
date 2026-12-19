package cloud.carenoteai.detect.heartbeat

import cloud.carenoteai.detect.api.DeviceEventTransport
import cloud.carenoteai.detect.api.EventSendResult
import cloud.carenoteai.detect.push.FcmTokenReporter
import cloud.carenoteai.detect.push.FcmTokenStorage
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.time.Instant
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 이슈 #118 할 일 1·2번, 완료 조건 4번: heartbeat는 보관함에 쌓지 않고 한 번만 보내며, 응답의 서버 시각으로 기기 시각과의 차이를 센다. */
class HeartbeatSenderTest {
    private val credentials = DeviceCredentials("https://example.invalid", "50000000-0000-4000-8000-000000000001", "test-token")
    private val state = HeartbeatState(
        batteryPct = 87,
        isCharging = true,
        temperatureC = 36.5,
        appVersion = "1.2.0",
        actualFps = 14.8,
        isCameraOk = true,
        isWsConnected = false,
        lastMotionEpochMs = 1_781_000_000_000L,
        isTooDark = false,
        pendingEventCount = 2,
    )

    private class RecordingTransport(private val result: (String) -> EventSendResult) : DeviceEventTransport {
        val bodies = mutableListOf<String>()

        override fun send(credentials: DeviceCredentials, body: String): EventSendResult {
            bodies += body
            return result(body)
        }
    }

    @Test
    fun `본문은 contracts HeartbeatEvent 모양이고 FCM 토큰은 바뀐 때만 싣는다`() {
        val event = HeartbeatSender.build(state, "0123456789ab", 1_781_000_060_000L, eventId = "e-1")
        val body = JSONObject(event.withSentAt(1_781_000_060_000L))
        assertEquals("HEARTBEAT", body.getString("type"))
        assertEquals("0123456789ab", body.getString("configVersion"))
        val payload = body.getJSONObject("payload")
        val keys = payload.keys().asSequence().toSet()
        assertEquals(
            setOf("batteryPct", "isCharging", "temperatureC", "appVersion", "actualFps", "isCameraOk", "isWsConnected", "lastMotionAt", "isTooDark", "deviceTime", "pendingEventCount"),
            keys,
        )
        assertEquals(Instant.ofEpochMilli(1_781_000_000_000L).toString(), payload.getString("lastMotionAt"))
        assertEquals(Instant.ofEpochMilli(1_781_000_060_000L).toString(), payload.getString("deviceTime"))
        assertFalse(payload.has("fcmToken"))

        val withToken = JSONObject(HeartbeatSender.build(state.copy(fcmToken = "fcm-test", temperatureC = null, lastMotionEpochMs = null), "v", 0).body).getJSONObject("payload")
        assertEquals("fcm-test", withToken.getString("fcmToken"))
        assertTrue(withToken.isNull("temperatureC"))
        assertTrue(withToken.isNull("lastMotionAt"))
    }

    @Test
    fun `서버가 꺼져 있으면 한 번만 보내고 버린다(다시 보내지 않음)`() {
        val transport = RecordingTransport { EventSendResult.RetryLater(null) }
        val sender = HeartbeatSender(transport, { credentials }, { 1_000L })
        assertEquals(HeartbeatResult.Dropped, sender.send(state, "v"))
        assertEquals(HeartbeatResult.Dropped, sender.send(state, "v"))
        // 두 번 부르면 두 번만 보냅니다. 앞서 실패한 heartbeat가 다음에 다시 실리지 않습니다.
        assertEquals(2, transport.bodies.size)
        assertTrue(transport.bodies.map { JSONObject(it).getString("eventId") }.toSet().size == 2)
    }

    @Test
    fun `응답의 서버 시각과 오간 시간 가운데의 기기 시각 차이를 돌려준다`() {
        val server = Instant.parse("2026-12-15T00:00:10Z")
        val transport = RecordingTransport { EventSendResult.Accepted(null, false, "2026-12-15T09:00:10+09:00") }
        val times = ArrayDeque(listOf(server.toEpochMilli() - 3_000L, server.toEpochMilli() - 1_000L))
        val sender = HeartbeatSender(transport, { credentials }, { times.removeFirst() })
        assertEquals(HeartbeatResult.Sent(2_000L), sender.send(state, "v"))
    }

    @Test
    fun `서버 시각이 없거나 읽지 못하면 차이는 null이다`() {
        assertNull(HeartbeatSender.clockOffsetOf(null, 0))
        assertNull(HeartbeatSender.clockOffsetOf("2026-12-15 09:00", 0))
    }

    @Test
    fun `폐기된 토큰이면 TokenRevoked, 등록 정보가 없으면 보내지 않는다`() {
        val revoked = HeartbeatSender(RecordingTransport { EventSendResult.TokenRevoked }, { credentials }, { 0L })
        assertEquals(HeartbeatResult.TokenRevoked, revoked.send(state, "v"))
        val transport = RecordingTransport { error("보내면 안 됨") }
        assertEquals(HeartbeatResult.Dropped, HeartbeatSender(transport, { null }, { 0L }).send(state, "v"))
        assertTrue(transport.bodies.isEmpty())
    }

    private class MemoryStorage : FcmTokenStorage {
        val values = mutableMapOf<String, String>()
        override fun get(key: String): String? = values[key]
        override fun put(key: String, value: String?) {
            if (value == null) values.remove(key) else values[key] = value
        }
    }

    private fun tokenOf(body: String): String? = JSONObject(body).getJSONObject("payload").optString("fcmToken").ifEmpty { null }

    @Test
    fun `이슈 1004 - 토큰이 바뀐 뒤의 heartbeat에 fcmToken을 싣고, 서버가 받으면 다음부터는 싣지 않는다`() {
        val tokens = FcmTokenReporter(MemoryStorage())
        val transport = RecordingTransport { EventSendResult.Accepted(null, false, null) }
        val sender = HeartbeatSender(transport, { credentials }, { 0L }, tokens)

        sender.send(state, "v")
        tokens.onToken("fcm-new-1")
        sender.send(state, "v")
        sender.send(state, "v")
        tokens.onToken("fcm-new-2")
        sender.send(state, "v")

        assertEquals(listOf(null, "fcm-new-1", null, "fcm-new-2"), transport.bodies.map(::tokenOf))
    }

    @Test
    fun `이슈 1004 - heartbeat를 서버가 받지 못하면 다음 heartbeat에 같은 토큰을 다시 싣는다`() {
        val tokens = FcmTokenReporter(MemoryStorage())
        var accept = false
        val transport = RecordingTransport { if (accept) EventSendResult.Accepted(null, false, null) else EventSendResult.RetryLater(null) }
        val sender = HeartbeatSender(transport, { credentials }, { 0L }, tokens)
        tokens.onToken("fcm-new")

        assertEquals(HeartbeatResult.Dropped, sender.send(state, "v"))
        accept = true
        sender.send(state, "v")
        sender.send(state, "v")

        assertEquals(listOf("fcm-new", "fcm-new", null), transport.bodies.map(::tokenOf))
    }

    @Test
    fun `이슈 1004 - 등록 요청에 실어 보낸 토큰은 heartbeat에 다시 싣지 않고, 다시 등록하면 받은 기록을 지운다`() {
        val tokens = FcmTokenReporter(MemoryStorage())
        tokens.onToken("fcm-registered")
        tokens.markReported("fcm-registered")
        assertNull(tokens.tokenToReport())

        tokens.forgetReported()
        assertEquals("fcm-registered", tokens.tokenToReport())

        tokens.onToken("")
        tokens.onToken(null)
        assertEquals("fcm-registered", tokens.tokenToReport())
    }
}
