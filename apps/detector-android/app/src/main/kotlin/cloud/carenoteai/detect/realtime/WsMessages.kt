package cloud.carenoteai.detect.realtime

import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.pose.Landmark
import java.time.Instant
import java.util.UUID
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** 서버가 감지 폰에 보내는 WebSocket 메시지 가운데 감지 앱이 쓰는 것(contracts `messages/websocket.ts`, 명세 06장 5). */
sealed interface ServerMessage {
    /** `AUTH_RESULT`. 실패면 서버가 연결을 끊습니다. [reason]은 오류 코드 이름만 담깁니다. */
    data class AuthResult(val isOk: Boolean, val reason: String?) : ServerMessage

    /** `PING`. 바로 `PONG`으로 답합니다. */
    data object Ping : ServerMessage

    /** `INCIDENT_MODE_START` */
    data class IncidentModeStart(val incidentId: String) : ServerMessage

    /** `INCIDENT_MODE_STOP` */
    data class IncidentModeStop(val incidentId: String) : ServerMessage

    /** `RECHECK_REQUEST`. 그 뒤의 좌표에 요청 번호와 늘어나는 순번을 싣습니다. */
    data class RecheckRequest(val incidentId: String, val recheckRequestId: String) : ServerMessage

    /** `STREAM_START`(영상 송출 지시, #185). */
    data class StreamStart(val instruction: StreamInstruction) : ServerMessage

    /** `STREAM_STOP`(영상 송출 멈춤, #185). */
    data class StreamStop(val roomName: String) : ServerMessage

    /** 감지 앱이 쓰지 않는 종류나 읽지 못한 메시지 */
    data object Other : ServerMessage
}

/**
 * WebSocket 메시지의 JSON(contracts `WsMessage`: `type`, `ts`, `traceId`, `payload`).
 * 토큰과 좌표는 로그에 남기지 않습니다. 토큰은 주소가 아니라 첫 메시지 `AUTH`에만 싣습니다.
 */
object WsMessages {
    fun auth(deviceToken: String, nowEpochMs: Long): String = envelope("AUTH", JSONObject().put("token", deviceToken), nowEpochMs)

    fun pong(nowEpochMs: Long): String = envelope("PONG", JSONObject(), nowEpochMs)

    /**
     * `SKELETON_FRAME`. [landmarks]는 관절 33개를 정해진 순서로 담고, 사람이 보이지 않으면 `null`입니다.
     * 재확인 중이 아니면 [recheckRequestId]는 `null`, [seq]는 0입니다.
     */
    fun skeletonFrame(frame: OutgoingFrame, nowEpochMs: Long): String {
        val payload = JSONObject()
            .put("incidentId", frame.incidentId)
            .put("deviceId", frame.deviceId)
            .put("posture", frame.posture.name)
            .put("lm", frame.landmarks?.let(::landmarksJson) ?: JSONObject.NULL)
            .put("recheckRequestId", frame.recheckRequestId ?: JSONObject.NULL)
            .put("seq", frame.seq)
        return envelope("SKELETON_FRAME", payload, nowEpochMs)
    }

    /** 서버 메시지를 읽습니다. 형식이 틀리면 [ServerMessage.Other]로 보고 버립니다. */
    fun parse(text: String): ServerMessage = try {
        val root = JSONObject(text)
        val payload = root.optJSONObject("payload") ?: JSONObject()
        when (root.optString("type")) {
            "AUTH_RESULT" -> ServerMessage.AuthResult(
                isOk = payload.optBoolean("isOk", false),
                reason = payload.takeUnless { it.isNull("reason") }?.optString("reason")?.takeIf { it.isNotEmpty() },
            )
            "PING" -> ServerMessage.Ping
            "INCIDENT_MODE_START" -> payload.idOrNull("incidentId")?.let { ServerMessage.IncidentModeStart(it) } ?: ServerMessage.Other
            "INCIDENT_MODE_STOP" -> payload.idOrNull("incidentId")?.let { ServerMessage.IncidentModeStop(it) } ?: ServerMessage.Other
            "RECHECK_REQUEST" -> {
                val incidentId = payload.idOrNull("incidentId")
                val requestId = payload.idOrNull("recheckRequestId")
                if (incidentId != null && requestId != null) ServerMessage.RecheckRequest(incidentId, requestId) else ServerMessage.Other
            }
            "STREAM_START" -> streamInstruction(payload)?.let { ServerMessage.StreamStart(it) } ?: ServerMessage.Other
            "STREAM_STOP" -> payload.idOrNull("roomName")?.let { ServerMessage.StreamStop(it) } ?: ServerMessage.Other
            else -> ServerMessage.Other
        }
    } catch (e: JSONException) {
        ServerMessage.Other
    }

    /** 송출 지시(`roomName`, `url`, `token`). 하나라도 비었으면 `null`. 상태 조회 응답의 `stream`도 같은 모양입니다. */
    fun streamInstruction(json: JSONObject?): StreamInstruction? {
        if (json == null) return null
        val roomName = json.idOrNull("roomName") ?: return null
        val url = json.idOrNull("url") ?: return null
        val token = json.idOrNull("token") ?: return null
        return StreamInstruction(roomName, url, token)
    }

    private fun JSONObject.idOrNull(key: String): String? = takeUnless { it.isNull(key) }?.optString(key)?.takeIf { it.isNotEmpty() }

    /** 좌표는 0~1로 자르고 `[x, y, 신뢰도]`로 담습니다(contracts `Landmark`). */
    private fun landmarksJson(landmarks: List<Landmark>): JSONArray {
        val array = JSONArray()
        for (point in landmarks) {
            array.put(JSONArray().put(unit(point.x)).put(unit(point.y)).put(unit(point.confidence)))
        }
        return array
    }

    private fun unit(value: Float): Double = value.toDouble().coerceIn(0.0, 1.0)

    private fun envelope(type: String, payload: JSONObject, nowEpochMs: Long): String = JSONObject()
        .put("type", type)
        .put("ts", Instant.ofEpochMilli(nowEpochMs).toString())
        .put("traceId", UUID.randomUUID().toString())
        .put("payload", payload)
        .toString()
}

/** 사건 모드에서 내보낼 좌표 한 프레임(contracts `SkeletonFramePayload`). */
data class OutgoingFrame(
    val incidentId: String,
    val deviceId: String,
    val posture: Posture,
    val landmarks: List<Landmark>?,
    val recheckRequestId: String?,
    val seq: Int,
)
