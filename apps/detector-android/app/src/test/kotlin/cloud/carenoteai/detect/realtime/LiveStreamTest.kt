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

    // 느려지면 송출 멈추기 (03 F-DET-07 마지막 항목, 이슈 #1017). 재개 지연 120초, heartbeat 60초마다 [LiveStream.onSlow]
    private val hold = 120
    private fun sec(s: Long) = s * 1000

    @Test
    fun `느려지면 송출만 멈추고 지시는 기억한다 - 멈춘 동안 온 지시는 보내지 않는다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.start(instruction(token = "t1"))
        live.onSlow(isSlow = true, nowMs = sec(0), resumeHoldSec = hold)
        assertTrue(live.isPausedForSlow)
        // 사건 모드의 상태 조회가 새 토큰을 계속 가져와도 멈춘 동안은 보내지 않습니다(사건 모드 자체는 그대로).
        live.onState(state(true, instruction(token = "t2")))
        live.onSlow(isSlow = true, nowMs = sec(60), resumeHoldSec = hold)
        assertEquals(listOf("publish:$ROOM:t1", "stop"), publisher.calls)
    }

    @Test
    fun `풀린 상태가 지연만큼 이어지면 가장 최근 지시로 같은 방에 다시 보낸다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.start(instruction(token = "t1"))
        live.onSlow(isSlow = true, nowMs = sec(0), resumeHoldSec = hold)
        live.onState(state(true, instruction(token = "t2")))
        live.onSlow(isSlow = false, nowMs = sec(60), resumeHoldSec = hold) // 풀림을 처음 봄
        live.onSlow(isSlow = false, nowMs = sec(120), resumeHoldSec = hold) // 60초 지남
        assertEquals(listOf("publish:$ROOM:t1", "stop"), publisher.calls)
        live.onSlow(isSlow = false, nowMs = sec(180), resumeHoldSec = hold) // 120초 지남
        assertFalse(live.isPausedForSlow)
        assertEquals(listOf("publish:$ROOM:t1", "stop", "publish:$ROOM:t2"), publisher.calls)
    }

    @Test
    fun `경계값 - 지연보다 1ms 짧으면 그대로, 같으면 다시 보낸다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.start(instruction())
        live.onSlow(isSlow = true, nowMs = 0, resumeHoldSec = hold)
        live.onSlow(isSlow = false, nowMs = 1_000, resumeHoldSec = hold)
        live.onSlow(isSlow = false, nowMs = 1_000 + sec(120) - 1, resumeHoldSec = hold)
        assertTrue(live.isPausedForSlow)
        live.onSlow(isSlow = false, nowMs = 1_000 + sec(120), resumeHoldSec = hold)
        assertFalse(live.isPausedForSlow)
        assertEquals(listOf("publish:$ROOM:t1", "stop", "publish:$ROOM:t1"), publisher.calls)
    }

    @Test
    fun `풀렸다 다시 느려지기를 되풀이해도 송출을 켰다 껐다 하지 않는다 - 다시 느려지면 처음부터 센다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.start(instruction())
        // 60초마다 느려짐·풀림이 번갈아 옴: 풀린 상태가 120초 이어진 적이 없으므로 한 번 멈춘 뒤 그대로 둡니다.
        for (i in 0 until 10) live.onSlow(isSlow = i % 2 == 0, nowMs = sec(60L * i), resumeHoldSec = hold)
        assertEquals(listOf("publish:$ROOM:t1", "stop"), publisher.calls)
        assertTrue(live.isPausedForSlow)
    }

    @Test
    fun `보내지 않을 때 느려지면 아무것도 하지 않고, 풀리기 전에 온 지시는 풀린 뒤 보낸다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.onSlow(isSlow = true, nowMs = sec(0), resumeHoldSec = hold)
        live.start(instruction())
        assertEquals(emptyList<String>(), publisher.calls)
        live.onSlow(isSlow = false, nowMs = sec(60), resumeHoldSec = hold)
        live.onSlow(isSlow = false, nowMs = sec(180), resumeHoldSec = hold)
        assertEquals(listOf("publish:$ROOM:t1"), publisher.calls)
    }

    @Test
    fun `멈춘 동안 사건이 끝나면 다시 보내지 않는다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.start(instruction())
        live.onSlow(isSlow = true, nowMs = sec(0), resumeHoldSec = hold)
        live.onState(state(false, null))
        live.onSlow(isSlow = false, nowMs = sec(60), resumeHoldSec = hold)
        live.onSlow(isSlow = false, nowMs = sec(180), resumeHoldSec = hold)
        assertFalse(live.isPausedForSlow)
        // 멈출 때 한 번, 사건이 끝날 때 한 번(송출기는 보내지 않을 때의 멈춤을 무시함). 다시 보내지는 않습니다.
        assertEquals(listOf("publish:$ROOM:t1", "stop", "stop"), publisher.calls)
    }

    @Test
    fun `설정 응답에 재개 지연 칸이 없으면 멈추지 않고, 멈춰 있었다면 바로 다시 보낸다`() {
        val publisher = FakePublisher()
        val live = LiveStream(publisher)
        live.start(instruction())
        live.onSlow(isSlow = true, nowMs = sec(0), resumeHoldSec = null)
        assertFalse(live.isPausedForSlow)
        live.onSlow(isSlow = true, nowMs = sec(60), resumeHoldSec = hold)
        live.onSlow(isSlow = true, nowMs = sec(120), resumeHoldSec = null)
        assertFalse(live.isPausedForSlow)
        assertEquals(listOf("publish:$ROOM:t1", "stop", "publish:$ROOM:t1"), publisher.calls)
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
