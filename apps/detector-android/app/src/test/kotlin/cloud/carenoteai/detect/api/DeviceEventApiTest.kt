package cloud.carenoteai.detect.api

import org.junit.Assert.assertEquals
import org.junit.Test

class DeviceEventApiTest {
    private fun error(code: String) = """{"error":{"code":"$code","message":"…","details":null,"traceId":"x"}}"""

    @Test
    fun `201·200은 사건 ID와 사건 모드 지시를 읽는다`() {
        val text = """{"data":{"incidentId":"b0a7","merged":false,"incidentMode":true},"meta":{"serverTime":"2026-12-08T14:32:43+09:00"}}"""
        assertEquals(EventSendResult.Accepted("b0a7", true, "2026-12-08T14:32:43+09:00"), DeviceEventApi.classify(201, text))
        assertEquals(EventSendResult.Accepted("b0a7", true, "2026-12-08T14:32:43+09:00"), DeviceEventApi.classify(200, text))
        assertEquals(EventSendResult.Accepted(null, false), DeviceEventApi.classify(201, """{"data":{"recorded":true}}"""))
        assertEquals(EventSendResult.Accepted(null, false), DeviceEventApi.classify(201, "<html>"))
    }

    @Test
    fun `폐기된 토큰만 TokenRevoked이고 그 밖의 401은 다시 보낸다`() {
        assertEquals(EventSendResult.TokenRevoked, DeviceEventApi.classify(401, error("DEVICE_TOKEN_REVOKED")))
        assertEquals(EventSendResult.RetryLater(401), DeviceEventApi.classify(401, error("UNAUTHORIZED")))
        assertEquals(EventSendResult.RetryLater(401), DeviceEventApi.classify(401, ""))
    }

    @Test
    fun `400 VALIDATION_FAILED와 409 RECIPIENT_NOT_ACTIVE·EVENT_TOO_OLD는 다시 보내지 않는다`() {
        assertEquals(EventSendResult.Rejected(400, "VALIDATION_FAILED"), DeviceEventApi.classify(400, error("VALIDATION_FAILED")))
        assertEquals(EventSendResult.Rejected(409, "RECIPIENT_NOT_ACTIVE"), DeviceEventApi.classify(409, error("RECIPIENT_NOT_ACTIVE")))
        assertEquals(EventSendResult.Rejected(409, "EVENT_TOO_OLD"), DeviceEventApi.classify(409, error("EVENT_TOO_OLD")))
    }

    @Test
    fun `5xx와 모르는 응답은 다시 보낸다`() {
        assertEquals(EventSendResult.RetryLater(500), DeviceEventApi.classify(500, error("INTERNAL_ERROR")))
        assertEquals(EventSendResult.RetryLater(503), DeviceEventApi.classify(503, error("SERVICE_NOT_READY")))
        assertEquals(EventSendResult.RetryLater(502), DeviceEventApi.classify(502, "<html>"))
        assertEquals(EventSendResult.RetryLater(409), DeviceEventApi.classify(409, error("SOMETHING_ELSE")))
        assertEquals(EventSendResult.RetryLater(400), DeviceEventApi.classify(400, "<html>"))
    }
}
