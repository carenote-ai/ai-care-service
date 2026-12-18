package cloud.carenoteai.detect.realtime

import cloud.carenoteai.detect.api.DeviceStateApi
import cloud.carenoteai.detect.api.PostureSummary
import cloud.carenoteai.detect.api.PostureSummaryReport
import cloud.carenoteai.detect.api.StateFetchResult
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.pose.Landmark
import cloud.carenoteai.detect.push.DeviceCommand
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private const val INCIDENT_ID = "10000000-0000-4000-8000-000000000001"
private const val REQUEST_ID = "20000000-0000-4000-8000-000000000001"
private const val DEVICE_ID = "50000000-0000-4000-8000-000000000001"
private const val NOW = 1_781_000_000_000L

class ReconnectBackoffTest {
    @Test
    fun `지터 없이 가운데 값이면 1초에서 두 배로 늘려 60초에서 멈춘다`() {
        val delays = (1..8).map { ReconnectBackoff.delayMs(it) { 0.5 } }
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 32_000L, 60_000L, 60_000L), delays)
    }

    @Test
    fun `지터는 30% 안이고 재연결 간격이 60초를 넘지 않는다`() {
        assertEquals(700L, ReconnectBackoff.delayMs(1) { 0.0 })
        assertTrue(ReconnectBackoff.delayMs(1) { 0.999_999 } in 1_000L..1_300L)
        for (failures in 1..20) {
            for (random in listOf(0.0, 0.25, 0.5, 0.75, 0.999_999)) {
                val delay = ReconnectBackoff.delayMs(failures) { random }
                assertTrue("간격 $delay", delay in 1L..60_000L)
            }
        }
    }
}

class WsMessagesTest {
    @Test
    fun `AUTH는 토큰을 본문에만 싣는다`() {
        val root = JSONObject(WsMessages.auth("device-token", NOW))
        assertEquals("AUTH", root.getString("type"))
        assertEquals("device-token", root.getJSONObject("payload").getString("token"))
        assertTrue(root.getString("ts").startsWith("2026-"))
        assertTrue(root.getString("traceId").isNotEmpty())
    }

    @Test
    fun `SKELETON_FRAME은 계약의 필드를 싣는다`() {
        val frame = OutgoingFrame(INCIDENT_ID, DEVICE_ID, Posture.LYING, List(33) { Landmark(0.2f, 1.5f, -0.4f, 0.9f) }, REQUEST_ID, 3)
        val root = JSONObject(WsMessages.skeletonFrame(frame, NOW))
        assertEquals("SKELETON_FRAME", root.getString("type"))
        val payload = root.getJSONObject("payload")
        assertEquals(INCIDENT_ID, payload.getString("incidentId"))
        assertEquals(DEVICE_ID, payload.getString("deviceId"))
        assertEquals("LYING", payload.getString("posture"))
        assertEquals(REQUEST_ID, payload.getString("recheckRequestId"))
        assertEquals(3, payload.getInt("seq"))
        val lm = payload.getJSONArray("lm")
        assertEquals(33, lm.length())
        // 좌표는 0~1로 자릅니다.
        assertEquals(1.0, lm.getJSONArray(0).getDouble(1), 0.0)
        // 실시간 좌표는 `[x, y, 신뢰도]` 그대로이고 z를 싣지 않습니다(명세 6장 3-1).
        assertEquals(3, lm.getJSONArray(0).length())
        assertEquals(0.9, lm.getJSONArray(0).getDouble(2), 1e-6)
    }

    @Test
    fun `재확인 중이 아니고 사람이 없으면 요청 번호와 좌표가 null이다`() {
        val frame = OutgoingFrame(INCIDENT_ID, DEVICE_ID, Posture.UNKNOWN, null, null, 0)
        val payload = JSONObject(WsMessages.skeletonFrame(frame, NOW)).getJSONObject("payload")
        assertTrue(payload.isNull("lm"))
        assertTrue(payload.isNull("recheckRequestId"))
        assertEquals(0, payload.getInt("seq"))
    }

    @Test
    fun `서버 메시지를 읽는다`() {
        fun msg(type: String, payload: String) = """{"type":"$type","ts":"2026-12-15T00:00:00Z","traceId":"t","payload":$payload}"""
        assertEquals(ServerMessage.Ping, WsMessages.parse(msg("PING", "{}")))
        assertEquals(ServerMessage.AuthResult(true, null), WsMessages.parse(msg("AUTH_RESULT", """{"isOk":true,"reason":null}""")))
        assertEquals(
            ServerMessage.AuthResult(false, "AUTH_TOKEN_INVALID"),
            WsMessages.parse(msg("AUTH_RESULT", """{"isOk":false,"reason":"AUTH_TOKEN_INVALID"}""")),
        )
        assertEquals(ServerMessage.IncidentModeStart(INCIDENT_ID), WsMessages.parse(msg("INCIDENT_MODE_START", """{"incidentId":"$INCIDENT_ID"}""")))
        assertEquals(ServerMessage.IncidentModeStop(INCIDENT_ID), WsMessages.parse(msg("INCIDENT_MODE_STOP", """{"incidentId":"$INCIDENT_ID"}""")))
        assertEquals(
            ServerMessage.RecheckRequest(INCIDENT_ID, REQUEST_ID),
            WsMessages.parse(msg("RECHECK_REQUEST", """{"incidentId":"$INCIDENT_ID","recheckRequestId":"$REQUEST_ID"}""")),
        )
        // 영상 송출 지시(#185)는 [StreamMessagesTest]에서 봅니다.
        assertEquals(ServerMessage.StreamStart(StreamInstruction("r", "u", "x")), WsMessages.parse(msg("STREAM_START", """{"roomName":"r","url":"u","token":"x"}""")))
        assertEquals(ServerMessage.Other, WsMessages.parse(msg("INCIDENT_MODE_START", "{}")))
        assertEquals(ServerMessage.Other, WsMessages.parse("not json"))
    }
}

class DeviceStateApiTest {
    @Test
    fun `200 응답의 사건 모드와 요청 번호를 읽는다`() {
        val result = DeviceStateApi.classify(
            200,
            """{"data":{"incidentMode":true,"incidentId":"$INCIDENT_ID","recoveryPending":false,"recheckRequestId":"$REQUEST_ID"},"meta":{"traceId":"t"}}""",
        )
        assertEquals(StateFetchResult.Received(DeviceState(true, INCIDENT_ID, REQUEST_ID)), result)
    }

    @Test
    fun `유지하지 말라는 답을 읽는다`() {
        val result = DeviceStateApi.classify(
            200,
            """{"data":{"incidentMode":false,"incidentId":null,"recoveryPending":false,"recheckRequestId":null},"meta":{"traceId":"t"}}""",
        )
        val state = (result as StateFetchResult.Received).state
        assertFalse(state.isIncidentMode)
        assertEquals(null, state.incidentId)
    }

    @Test
    fun `폐기 토큰과 실패를 나눈다`() {
        assertEquals(StateFetchResult.TokenRevoked, DeviceStateApi.classify(401, """{"error":{"code":"DEVICE_TOKEN_REVOKED"}}"""))
        assertEquals(StateFetchResult.Failed(401), DeviceStateApi.classify(401, """{"error":{"code":"AUTH_TOKEN_INVALID"}}"""))
        assertEquals(StateFetchResult.Failed(503), DeviceStateApi.classify(503, ""))
        assertEquals(StateFetchResult.Failed(200), DeviceStateApi.classify(200, """{"data":{}}"""))
    }

    @Test
    fun `경로에 토큰을 싣지 않는다`() {
        assertEquals("/api/v1/devices/$DEVICE_ID/state", DeviceStateApi.statePath(DEVICE_ID))
    }

    @Test
    fun `자세 요약은 쿼리에 싣고 좌표는 싣지 않는다`() {
        assertEquals("", DeviceStateApi.query(null))
        assertEquals("?posture=LYING&seq=0", DeviceStateApi.query(PostureSummaryReport(PostureSummary.LYING, null, 0)))
        assertEquals(
            "?posture=SIT_OR_STAND&recheckRequestId=$REQUEST_ID&seq=3",
            DeviceStateApi.query(PostureSummaryReport(PostureSummary.SIT_OR_STAND, REQUEST_ID, 3)),
        )
    }

    @Test
    fun `409 재확인 자료 거부는 Rejected이고 그 밖의 409는 실패다`() {
        assertEquals(StateFetchResult.Rejected, DeviceStateApi.classify(409, """{"error":{"code":"RECHECK_DATA_REJECTED"}}"""))
        assertEquals(StateFetchResult.Failed(409), DeviceStateApi.classify(409, """{"error":{"code":"OTHER"}}"""))
    }
}

class RealtimeAddressTest {
    @Test
    fun `서버 주소에서 WebSocket 주소를 만들고 토큰을 싣지 않는다`() {
        assertEquals("wss://api.example.test/api/v1/realtime", RealtimeClient.realtimeUrl("https://api.example.test/"))
        assertEquals("ws://10.0.2.2:3000/api/v1/realtime", RealtimeClient.realtimeUrl("http://10.0.2.2:3000"))
        assertEquals(null, RealtimeClient.realtimeUrl("ftp://example.test"))
    }

    @Test
    fun `FCM 데이터의 command가 CHECK_STATE일 때만 상태를 확인한다`() {
        assertTrue(DeviceCommand.isCheckState(mapOf("command" to "CHECK_STATE")))
        assertFalse(DeviceCommand.isCheckState(mapOf("command" to "OTHER")))
        assertFalse(DeviceCommand.isCheckState(emptyMap()))
    }
}
