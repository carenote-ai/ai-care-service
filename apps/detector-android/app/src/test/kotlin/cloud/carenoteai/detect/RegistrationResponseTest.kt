package cloud.carenoteai.detect

import cloud.carenoteai.detect.api.DeviceRegistration
import cloud.carenoteai.detect.api.DeviceRegistrationApi
import cloud.carenoteai.detect.api.RegistrationResult
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RegistrationResponseTest {
    @Test
    fun `201이면 기기 ID·토큰·대상자 이름·주소를 읽는다`() {
        val text = """
            {"data":{"deviceId":"50000000-0000-4000-8000-000000000001","deviceToken":"t.o.k","location":"LIVING_ROOM","label":"거실",
             "recipient":{"name":"가상대상자","addressRegion":"가상시 가상동"},"serverTime":"2026-12-12T00:00:00.000Z"},
             "meta":{"traceId":"x"}}
        """.trimIndent()
        assertEquals(
            RegistrationResult.Success(
                DeviceRegistration("50000000-0000-4000-8000-000000000001", "t.o.k", "LIVING_ROOM", "거실", "가상대상자", "가상시 가상동"),
            ),
            DeviceRegistrationApi.parseResponse(201, text),
        )
    }

    @Test
    fun `오류 응답은 오류 코드를 돌려준다`() {
        val text = """{"error":{"code":"REGISTRATION_CODE_USED","message":"이미 사용한 코드입니다.","details":null,"traceId":"x"}}"""
        assertEquals(RegistrationResult.Rejected("REGISTRATION_CODE_USED"), DeviceRegistrationApi.parseResponse(409, text))
        assertEquals(RegistrationResult.Rejected(null), DeviceRegistrationApi.parseResponse(500, """{}"""))
    }

    @Test
    fun `읽을 수 없는 응답은 연결 오류로 본다`() {
        assertEquals(RegistrationResult.NetworkError, DeviceRegistrationApi.parseResponse(201, "<html>"))
        assertEquals(RegistrationResult.NetworkError, DeviceRegistrationApi.parseResponse(201, """{"data":{}}"""))
    }

    @Test
    fun `이슈 1004 - 등록 요청에 FCM 토큰을 싣고, 못 받았으면 null로 보낸다`() {
        val withToken = JSONObject(DeviceRegistrationApi.requestBody("ABC123", "fcm-test", "1.2.0"))
        assertEquals(setOf("code", "fcmToken", "appVersion"), withToken.keys().asSequence().toSet())
        assertEquals("fcm-test", withToken.getString("fcmToken"))
        assertTrue(JSONObject(DeviceRegistrationApi.requestBody("ABC123", null, "1.2.0")).isNull("fcmToken"))
    }
}
