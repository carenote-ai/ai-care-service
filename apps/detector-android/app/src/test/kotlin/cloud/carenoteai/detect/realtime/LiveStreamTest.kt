package cloud.carenoteai.detect.realtime

import cloud.carenoteai.detect.api.DeviceStateApi
import cloud.carenoteai.detect.api.StateFetchResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private const val INCIDENT = "10000000-0000-4000-8000-000000000001"
private const val ROOM = "incident-$INCIDENT"
private const val OTHER_ROOM = "incident-10000000-0000-4000-8000-000000000002"

// 실시간 영상 송출 지시 (명세 03 F-LIVE-03 1·5번, 이슈 #185). LiveKit 연결은 가짜로 바꿔 지시만 봅니다.
class LiveStreamTest {
    private class FakePublisher : StreamPublisher {
        val calls = mutableListOf<String>()
        override fun publish(instruction: StreamInstruction) {
            calls += "publish:${instruction.roomName}:${instruction.token}"
        }
        override fun stop() {
            calls += "stop"
        }
    }

    private fun instruction(room: String = ROOM, token: String = "t1") = StreamInstruction(room, "wss://live.example", token)
    private fun state(isIncidentMode: Boolean, stream: StreamInstruction?) = DeviceState(isIncidentMode, INCIDENT, null, stream = stream)

    @Test
    fun `STREAM_START로 보내고 같은 방의 STREAM_STOP으로 멈춘다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.start(instruction())
        live.stop(ROOM)
        assertEquals(listOf("publish:$ROOM:t1", "stop"), publisher.calls)
    }

    @Test
    fun `다른 방의 STREAM_STOP과 보내지 않을 때의 멈춤은 무시한다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.stop(ROOM)
        live.stopAll()
        live.start(instruction())
        live.stop(OTHER_ROOM)
        assertEquals(listOf("publish:$ROOM:t1"), publisher.calls)
    }

    @Test
    fun `상태 조회의 stream이 있으면 보내고 null이거나 사건 모드가 아니면 멈춘다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        // WebSocket이 끊겨 놓친 지시를 상태 조회로 받아 옴. 다음 조회는 새 토큰을 싣고 오며, 연결이 살아 있는지는 송출기가 봅니다.
        live.onState(state(true, instruction(token = "t1")))
        live.onState(state(true, instruction(token = "t2")))
        // 서버가 송출을 그만두라고 함(사건 종료, 동의 철회, 열람 시간 끝, 방 닫힘)
        live.onState(state(true, null))
        live.onState(state(true, null))
        live.onState(state(true, instruction(token = "t3")))
        live.onState(state(false, instruction(token = "t4")))
        assertEquals(listOf("publish:$ROOM:t1", "publish:$ROOM:t2", "stop", "publish:$ROOM:t3", "stop"), publisher.calls)
    }

    @Test
    fun `다른 사건의 지시가 오면 그 방으로 옮기고 앞 방의 STREAM_STOP은 무시한다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.start(instruction())
        live.start(instruction(room = OTHER_ROOM, token = "t2"))
        live.stop(ROOM)
        live.stopAll()
        assertEquals(listOf("publish:$ROOM:t1", "publish:$OTHER_ROOM:t2", "stop"), publisher.calls)
    }

    @Test
    fun `송출 지시의 문자열에는 토큰이 들어가지 않는다`() {
        val text = instruction(token = "secret-token").toString()
        assertFalse(text.contains("secret-token"))
        assertTrue(text.contains(ROOM))
    }
}

class StreamMessagesTest {
    private fun ws(type: String, payload: String) = """{"type":"$type","ts":"2026-12-18T00:00:00Z","traceId":"t","payload":$payload}"""

    @Test
    fun `STREAM_START와 STREAM_STOP을 읽는다`() {
        assertEquals(
            ServerMessage.StreamStart(StreamInstruction(ROOM, "wss://live.example", "tok")),
            WsMessages.parse(ws("STREAM_START", """{"roomName":"$ROOM","url":"wss://live.example","token":"tok"}""")),
        )
        assertEquals(ServerMessage.StreamStop(ROOM), WsMessages.parse(ws("STREAM_STOP", """{"roomName":"$ROOM"}""")))
    }

    @Test
    fun `칸이 비었거나 없는 송출 지시는 버린다`() {
        assertEquals(ServerMessage.Other, WsMessages.parse(ws("STREAM_START", """{"roomName":"$ROOM","url":"wss://live.example","token":""}""")))
        assertEquals(ServerMessage.Other, WsMessages.parse(ws("STREAM_START", """{"roomName":"$ROOM","token":"tok"}""")))
        assertEquals(ServerMessage.Other, WsMessages.parse(ws("STREAM_STOP", """{}""")))
    }

    @Test
    fun `상태 조회 응답의 stream을 읽고 null이거나 없으면 null이다`() {
        val withStream = DeviceStateApi.classify(
            200,
            """{"data":{"incidentMode":true,"incidentId":"$INCIDENT","recoveryPending":false,"recheckRequestId":null,"stream":{"roomName":"$ROOM","url":"wss://live.example","token":"tok"}},"meta":{"traceId":"t"}}""",
        )
        assertEquals(StreamInstruction(ROOM, "wss://live.example", "tok"), (withStream as StateFetchResult.Received).state.stream)
        val nullStream = DeviceStateApi.classify(200, """{"data":{"incidentMode":true,"incidentId":"$INCIDENT","recoveryPending":false,"recheckRequestId":null,"stream":null},"meta":{"traceId":"t"}}""")
        assertEquals(null, (nullStream as StateFetchResult.Received).state.stream)
        // 이 칸이 없는 옛 서버 응답
        val legacy = DeviceStateApi.classify(200, """{"data":{"incidentMode":true,"incidentId":"$INCIDENT","recheckRequestId":null},"meta":{"traceId":"t"}}""")
        assertEquals(null, (legacy as StateFetchResult.Received).state.stream)
    }
}
