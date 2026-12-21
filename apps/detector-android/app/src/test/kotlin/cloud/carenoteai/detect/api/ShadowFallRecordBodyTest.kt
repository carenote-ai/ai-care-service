package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.outbox.CONFIG_VERSION
import cloud.carenoteai.detect.outbox.EPOCH_OFFSET_MS
import java.time.Instant
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/** contracts `ShadowFallRecordEvent`(06장 3-1 "기록 전용 메시지", 이슈 #596 할 일 7번) */
class ShadowFallRecordBodyTest {
    @Test
    fun `점수·시각·모델 버전만 싣고 좌표 클립·특징값·의심 점수는 싣지 않는다`() {
        val exceededAt = EPOCH_OFFSET_MS + 5_000L
        val now = EPOCH_OFFSET_MS + 5_400L
        val event = PendingEvent.shadowFallRecord(exceededAt, "3f9c0a1b7d2e", 0.71, CONFIG_VERSION, now)
        val body = JSONObject(event.withSentAt(now))

        assertEquals(event.eventId, UUID.fromString(body.getString("eventId")).toString())
        assertEquals("SHADOW_FALL_RECORD", body.getString("type"))
        assertEquals(Instant.ofEpochMilli(exceededAt).toString(), body.getString("occurredAt"))
        assertEquals(CONFIG_VERSION, body.getString("configVersion"))
        assertEquals(Instant.ofEpochMilli(now).toString(), body.getString("sentAt"))

        val payload = body.getJSONObject("payload")
        assertEquals(setOf("exceededAt", "shadowModel"), payload.keys().asSequence().toSet())
        assertEquals(Instant.ofEpochMilli(exceededAt).toString(), payload.getString("exceededAt"))
        val shadow = payload.getJSONObject("shadowModel")
        assertEquals(setOf("version", "score"), shadow.keys().asSequence().toSet())
        assertEquals("3f9c0a1b7d2e", shadow.getString("version"))
        assertEquals(0.71, shadow.getDouble("score"), 0.0)
    }

    @Test
    fun `보관함에 쌓지 않는 종류다`() {
        assertFalse(DeviceEventType.SHADOW_FALL_RECORD.isRetained)
    }
}
