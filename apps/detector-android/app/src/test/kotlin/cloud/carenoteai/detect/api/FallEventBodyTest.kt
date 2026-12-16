package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.outbox.CONFIG_VERSION
import cloud.carenoteai.detect.outbox.EPOCH_OFFSET_MS
import cloud.carenoteai.detect.outbox.sampleFall
import java.time.Instant
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** contracts `FallDetectedEvent`(06장 3-1)의 키와 값 모양. */
class FallEventBodyTest {
    @Test
    fun `낙상 이벤트는 UUID·후보·확정·보낸 시각·설정 버전·직전 좌표를 싣는다`() {
        val fall = sampleFall()
        val now = EPOCH_OFFSET_MS + 1_050_000L
        val event = PendingEvent.fallDetected(fall, CONFIG_VERSION, EPOCH_OFFSET_MS, now)
        val body = JSONObject(event.withSentAt(now))

        assertEquals(event.eventId, UUID.fromString(body.getString("eventId")).toString())
        assertEquals("FALL_DETECTED", body.getString("type"))
        assertEquals(Instant.ofEpochMilli(EPOCH_OFFSET_MS + fall.candidateAtMs).toString(), body.getString("occurredAt"))
        assertEquals(Instant.ofEpochMilli(now).toString(), body.getString("sentAt"))
        assertEquals(CONFIG_VERSION, body.getString("configVersion"))

        val payload = body.getJSONObject("payload")
        assertEquals(Instant.ofEpochMilli(EPOCH_OFFSET_MS + fall.confirmedAtMs).toString(), payload.getString("confirmedAt"))
        assertEquals(82.0, payload.getDouble("score"), 0.0)
        val clip = payload.getJSONObject("clip")
        assertEquals(1, clip.getInt("schemaVersion"))
        assertEquals("mediapipe-pose-33", clip.getString("landmarkModel"))
        assertEquals(fall.clip.size, clip.getJSONArray("frames").length())
        assertEquals(33, clip.getJSONArray("frames").getJSONObject(0).getJSONArray("lm").length())
        assertTrue(!body.has("isTest"))
    }

    @Test
    fun `섀도 모델 결과를 주면 payload의 shadowModel에 싣고, 없는 값은 null로 싣는다`() {
        val fall = sampleFall()
        val now = EPOCH_OFFSET_MS + 1_050_000L
        val with = JSONObject(PendingEvent.fallDetected(fall, CONFIG_VERSION, EPOCH_OFFSET_MS, now, shadowModel = ShadowModelResult("3f9c0a1b7d2e", null)).body)
            .getJSONObject("payload").getJSONObject("shadowModel")
        assertEquals("3f9c0a1b7d2e", with.getString("version"))
        assertTrue(with.isNull("score"))
        val none = JSONObject(PendingEvent.fallDetected(fall, CONFIG_VERSION, EPOCH_OFFSET_MS, now, shadowModel = ShadowModelResult(null, null)).body)
            .getJSONObject("payload").getJSONObject("shadowModel")
        assertTrue(none.isNull("version") && none.isNull("score"))
        // 결과를 주지 않으면(옛 동작) 칸을 싣지 않습니다.
        assertTrue(!JSONObject(PendingEvent.fallDetected(fall, CONFIG_VERSION, EPOCH_OFFSET_MS, now).body).getJSONObject("payload").has("shadowModel"))
    }

    @Test
    fun `낙상·누움·활동 요약만 보관함에 쌓는 종류다`() {
        assertEquals(
            setOf(DeviceEventType.FALL_DETECTED, DeviceEventType.LYING_DETECTED, DeviceEventType.ACTIVITY_BATCH),
            DeviceEventType.entries.filter { it.isRetained }.toSet(),
        )
    }
}
