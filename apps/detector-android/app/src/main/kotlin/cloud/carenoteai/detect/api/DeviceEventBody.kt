package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.activity.ActivityHour
import cloud.carenoteai.detect.activity.toPayload
import cloud.carenoteai.detect.judge.FallDetection
import cloud.carenoteai.detect.judge.LyingDetection
import java.time.Instant
import java.util.UUID
import org.json.JSONObject

/**
 * contracts `DeviceEventType`. [isRetained]는 보내지 못했을 때 보관함에 쌓아 다시 보내는지입니다.
 * 낙상·누움 기록(03 F-DET-03 6번)과 활동 요약(03 F-DET-06 4번)을 쌓습니다. 둘은 보관함이 달라 활동 요약이 낙상 기록을 밀어내지 않습니다.
 * heartbeat·섀도 기록 전용 메시지는 쌓지 않습니다(이슈 #112 하지 말 것, F-DET-02).
 */
enum class DeviceEventType(val isRetained: Boolean) {
    FALL_DETECTED(true),
    LYING_DETECTED(true),
    HEARTBEAT(false),
    ACTIVITY_BATCH(true),
    SHADOW_FALL_RECORD(false),
}

/**
 * 보낼 이벤트 하나. [body]는 `sentAt`을 뺀 공통 봉투와 `payload`입니다. `sentAt`은 보낼 때마다 그 시각으로 채웁니다([withSentAt]).
 * [createdAtEpochMs]는 보관함의 24시간 상한과 순서에 씁니다(기기 시각).
 */
data class PendingEvent(
    val eventId: String,
    val type: DeviceEventType,
    val createdAtEpochMs: Long,
    val body: String,
) {
    /** 보낼 본문. 같은 `eventId`로 다시 보내도 `sentAt`은 그때의 시각입니다(서버가 `sentAt`과 감지 시각의 차이로 늦음을 셈). */
    fun withSentAt(nowEpochMs: Long): String = JSONObject(body).put("sentAt", Instant.ofEpochMilli(nowEpochMs).toString()).toString()

    companion object {
        /**
         * contracts `FallDetectedEvent` (06장 3-1). 이벤트 ID는 기기에서 UUID로 만들고, `occurredAt`은 낙상 후보 시각입니다.
         * [epochOffsetMs]는 기기 시각(1970년부터의 밀리초)에서 프레임 시계를 뺀 값입니다([FallDetection]).
         * [shadowModel]이 있으면 `payload.shadowModel`에 싣습니다(기록용, 03 F-DET-02). 판정·경보에는 쓰지 않습니다.
         */
        fun fallDetected(
            fall: FallDetection,
            configVersion: String,
            epochOffsetMs: Long,
            nowEpochMs: Long,
            eventId: String = UUID.randomUUID().toString(),
            shadowModel: ShadowModelResult? = null,
        ): PendingEvent {
            val payload = fall.toPayload(epochOffsetMs)
            shadowModel?.let { payload.put("shadowModel", it.toJson()) }
            return envelope(eventId, DeviceEventType.FALL_DETECTED, fall.occurredAt(epochOffsetMs), configVersion, payload, nowEpochMs)
        }

        /**
         * contracts `LyingDetectedEvent` (03 F-DET-04 4번, 06장 3-1). `occurredAt`은 기준을 채운 시각이고, 누움 시작 시각은 `payload.lyingSince`입니다.
         * [epochOffsetMs]는 기기 시각(1970년부터의 밀리초)에서 프레임 시계를 뺀 값입니다.
         */
        fun lyingDetected(
            lying: LyingDetection,
            configVersion: String,
            epochOffsetMs: Long,
            nowEpochMs: Long,
            eventId: String = UUID.randomUUID().toString(),
        ): PendingEvent =
            envelope(eventId, DeviceEventType.LYING_DETECTED, lying.occurredAt(epochOffsetMs), configVersion, lying.toPayload(epochOffsetMs), nowEpochMs)

        /** contracts `ActivityBatchEvent` (03 F-DET-06, 06장 3-1). 보관함의 24시간은 묶음이 끝난 때부터 셉니다(서버와 같음). */
        fun activityBatch(hour: ActivityHour, configVersion: String, eventId: String = UUID.randomUUID().toString()): PendingEvent =
            envelope(
                eventId,
                DeviceEventType.ACTIVITY_BATCH,
                Instant.ofEpochMilli(hour.hourStartEpochMs).toString(),
                configVersion,
                hour.toPayload(),
                hour.hourEndEpochMs,
            )

        /**
         * contracts `ShadowFallRecordEvent`(03 F-DET-02, 06장 3-1 "기록 전용 메시지", 부록 B 320번, `[제안]`·보안 확인 전).
         * 점수·시각·모델 버전만 싣고 좌표 클립·특징값·의심 점수는 싣지 않습니다. `occurredAt`과 `exceededAt`은 모두 점수가 기준을 넘은 때의 기기 시각입니다.
         */
        fun shadowFallRecord(
            exceededAtEpochMs: Long,
            version: String,
            score: Double,
            configVersion: String,
            nowEpochMs: Long,
            eventId: String = UUID.randomUUID().toString(),
        ): PendingEvent {
            val exceededAt = Instant.ofEpochMilli(exceededAtEpochMs).toString()
            val payload = JSONObject()
                .put("exceededAt", exceededAt)
                .put("shadowModel", JSONObject().put("version", version).put("score", score))
            return envelope(eventId, DeviceEventType.SHADOW_FALL_RECORD, exceededAt, configVersion, payload, nowEpochMs)
        }

        /** 공통 봉투(`eventId`, `type`, `occurredAt`, `configVersion`, `payload`). */
        fun envelope(
            eventId: String,
            type: DeviceEventType,
            occurredAt: String,
            configVersion: String,
            payload: JSONObject,
            nowEpochMs: Long,
        ): PendingEvent {
            val body = JSONObject()
                .put("eventId", eventId)
                .put("type", type.name)
                .put("occurredAt", occurredAt)
                .put("configVersion", configVersion)
                .put("payload", payload)
            return PendingEvent(eventId, type, nowEpochMs, body.toString())
        }
    }
}

/**
 * contracts `ShadowModelResult`(03 F-DET-02, 06장 3-1). 기록용이고 경보·의심 점수·119·서버 재계산에 쓰지 않습니다.
 * [version]은 모델 파일 SHA-256의 앞 12자이고 앱에 모델이 없으면 `null`, [score]는 모델 점수 0~1이고 못 냈으면 `null`입니다.
 */
data class ShadowModelResult(val version: String?, val score: Double?) {
    fun toJson(): JSONObject = JSONObject()
        .put("version", version ?: JSONObject.NULL)
        .put("score", score ?: JSONObject.NULL)
}
