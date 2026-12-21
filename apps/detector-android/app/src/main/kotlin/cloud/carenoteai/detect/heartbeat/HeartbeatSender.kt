package cloud.carenoteai.detect.heartbeat

import cloud.carenoteai.detect.api.DeviceEventTransport
import cloud.carenoteai.detect.api.DeviceEventType
import cloud.carenoteai.detect.api.EventSendResult
import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.push.FcmTokenReporter
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.time.Instant
import java.time.OffsetDateTime
import java.time.format.DateTimeParseException
import java.util.UUID
import org.json.JSONObject

/** heartbeat 한 번에 싣는 기기 상태(contracts `HeartbeatPayload`). 감지 서비스가 보내기 직전에 모읍니다. */
data class HeartbeatState(
    val batteryPct: Int,
    val isCharging: Boolean,
    /** 기기(배터리) 온도. 읽지 못하면 `null` */
    val temperatureC: Double?,
    val appVersion: String,
    val actualFps: Double,
    val isCameraOk: Boolean,
    val isWsConnected: Boolean,
    /** 마지막 움직임 시각(기기 시각 밀리초). 못 봤으면 `null` */
    val lastMotionEpochMs: Long?,
    val isTooDark: Boolean,
    val pendingEventCount: Int,
    /** FCM 토큰이 새로 발급되거나 바뀐 때만 싣습니다(부록 B 134번). 로그에 남기지 않습니다. */
    val fcmToken: String? = null,
)

/** heartbeat 한 번 보낸 결과. 실패해도 다시 보내지 않습니다(02 F-DEV-05 "heartbeat는 쌓지 않습니다"). */
sealed interface HeartbeatResult {
    /** 서버가 받음. [clockOffsetMs]는 서버 시각 − 기기 시각(응답에 서버 시각이 없으면 `null`) */
    data class Sent(val clockOffsetMs: Long?) : HeartbeatResult

    /** 401 `DEVICE_TOKEN_REVOKED`. 감지를 멈추는 일은 부른 쪽이 합니다. */
    data object TokenRevoked : HeartbeatResult

    /** 등록 정보가 없거나, 서버에 닿지 못했거나, 서버가 받지 않음. 이 heartbeat는 버립니다. */
    data object Dropped : HeartbeatResult
}

/**
 * heartbeat를 한 번 보냅니다(02 F-DEV-04 1·2번, 이슈 #118 할 일 1·2번). 보관함([cloud.carenoteai.detect.outbox.EventOutbox])을 거치지 않고
 * 바로 한 번만 보냅니다. 서버가 꺼져 있던 동안의 heartbeat는 다시 보내지 않습니다(F-DEV-05, 이슈 하지 말 것).
 * 응답의 서버 시각(`meta.serverTime`)과 기기 시각의 차이를 돌려줍니다. 요청이 오간 시간의 가운데를 기기 시각으로 봅니다.
 * [fcmTokens]가 있으면 서버가 아직 받지 않은 FCM 토큰을 싣고, 서버가 받으면 받은 것으로 둡니다(이슈 #1004). 못 보내면 다음 heartbeat에 다시 싣습니다.
 * 본문·토큰은 로그에 남기지 않습니다.
 */
class HeartbeatSender(
    private val transport: DeviceEventTransport,
    private val credentials: () -> DeviceCredentials?,
    private val clock: () -> Long,
    private val fcmTokens: FcmTokenReporter? = null,
) {
    fun send(state: HeartbeatState, configVersion: String): HeartbeatResult {
        val current = credentials() ?: return HeartbeatResult.Dropped
        val startMs = clock()
        val fcmToken = state.fcmToken ?: fcmTokens?.tokenToReport()
        val event = build(state.copy(fcmToken = fcmToken), configVersion, startMs)
        return when (val result = transport.send(current, event.withSentAt(startMs))) {
            is EventSendResult.Accepted -> {
                fcmToken?.let { fcmTokens?.markReported(it) }
                HeartbeatResult.Sent(clockOffsetOf(result.serverTime, (startMs + clock()) / 2)) // 숫자 허용: 오간 시간의 가운데
            }
            EventSendResult.TokenRevoked -> HeartbeatResult.TokenRevoked
            is EventSendResult.Rejected, is EventSendResult.RetryLater -> HeartbeatResult.Dropped
        }
    }

    companion object {
        /** contracts `HeartbeatEvent`(06장 3-1). `occurredAt`과 `deviceTime`은 만든 때의 기기 시각입니다. */
        fun build(state: HeartbeatState, configVersion: String, nowEpochMs: Long, eventId: String = UUID.randomUUID().toString()): PendingEvent {
            val now = Instant.ofEpochMilli(nowEpochMs).toString()
            val payload = JSONObject()
                .put("batteryPct", state.batteryPct)
                .put("isCharging", state.isCharging)
                .put("temperatureC", state.temperatureC ?: JSONObject.NULL)
                .put("appVersion", state.appVersion)
                .put("actualFps", state.actualFps)
                .put("isCameraOk", state.isCameraOk)
                .put("isWsConnected", state.isWsConnected)
                .put("lastMotionAt", state.lastMotionEpochMs?.let { Instant.ofEpochMilli(it).toString() } ?: JSONObject.NULL)
                .put("isTooDark", state.isTooDark)
                .put("deviceTime", now)
                .put("pendingEventCount", state.pendingEventCount)
            state.fcmToken?.let { payload.put("fcmToken", it) }
            return PendingEvent.envelope(eventId, DeviceEventType.HEARTBEAT, now, configVersion, payload, nowEpochMs)
        }

        /** 서버 시각(오프셋 붙은 ISO 8601) − 기기 시각. 읽지 못하면 `null` */
        fun clockOffsetOf(serverTime: String?, deviceEpochMs: Long): Long? {
            if (serverTime == null) return null
            return try {
                OffsetDateTime.parse(serverTime).toInstant().toEpochMilli() - deviceEpochMs
            } catch (e: DateTimeParseException) {
                null
            }
        }
    }
}
