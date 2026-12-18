package cloud.carenoteai.detect.realtime

/**
 * 영상 송출 지시(contracts `StreamStartPayload`·`DeviceStreamInstruction`, 명세 03 F-LIVE-03 1번, 이슈 #185).
 * [token]은 송출만 할 수 있는 LiveKit 토큰입니다. 로그에 남지 않게 [toString]에서 뺍니다.
 */
data class StreamInstruction(val roomName: String, val url: String, val token: String) {
    override fun toString(): String = "StreamInstruction(roomName=$roomName)"
}

/** 실제로 LiveKit 방에 들어가 영상을 보내는 쪽. 시험에서는 가짜를 넣습니다. */
interface StreamPublisher {
    /** 이 방으로 보냅니다. 이미 같은 방에 연결돼 있거나 연결 중이면 그대로 둡니다. 다른 방이면 앞 방을 끊고 옮깁니다. */
    fun publish(instruction: StreamInstruction)

    /** 보내기를 멈추고 방에서 나갑니다. 보내고 있지 않으면 아무것도 하지 않습니다. */
    fun stop()
}

/**
 * 감지 앱의 영상 송출 지시를 모읍니다(#185). 지시는 세 곳에서 옵니다.
 * - WebSocket `STREAM_START`·`STREAM_STOP`([start]·[stop])
 * - 상태 조회 `GET /devices/{deviceId}/state`의 `stream`([onState]): WebSocket이 끊겨 있던 기기가 놓친 지시를 받아 옵니다.
 *   `stream`이 `null`이면 멈춥니다. 서버는 사건이 끝났거나, 동의를 거뒀거나, 열람 시간이 지났거나, 방이 닫혔으면 `null`을 줍니다.
 *   상태 조회는 사건 모드에서 주기적으로 돌므로, 연결이 끊겨 방에서 나가졌을 때 새 토큰으로 다시 들어가는 길도 됩니다.
 * - 사건 모드가 꺼짐([stopAll])
 *
 * WebSocket 수신·상태 조회 스레드가 함께 부르므로 잠금 안에서 돕니다.
 */
class LiveStream(private val publisher: StreamPublisher) {
    private var roomName: String? = null

    @Synchronized
    fun start(instruction: StreamInstruction) {
        roomName = instruction.roomName
        publisher.publish(instruction)
    }

    /** [roomName]의 송출을 멈춥니다. 지금 보내는 방과 다르면(이미 다른 사건으로 옮김) 무시합니다. `null`이면 방과 상관없이 멈춥니다. */
    @Synchronized
    fun stop(roomName: String?) {
        val current = this.roomName ?: return
        if (roomName != null && roomName != current) return
        this.roomName = null
        publisher.stop()
    }

    fun stopAll() = stop(null)

    /** 상태 조회의 답. 사건 모드이고 송출 지시가 있으면 보내고, 아니면 멈춥니다. */
    @Synchronized
    fun onState(state: DeviceState) {
        val instruction = state.stream
        if (state.isIncidentMode && instruction != null) start(instruction) else stopAll()
    }
}
