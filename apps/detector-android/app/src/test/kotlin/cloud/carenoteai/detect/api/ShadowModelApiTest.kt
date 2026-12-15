package cloud.carenoteai.detect.api

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** `GET /devices/{deviceId}/shadow-model` 응답 읽기(06장 3-9, contracts `DeviceShadowModelResponse`). URL은 가짜 주소만 씁니다. */
class ShadowModelApiTest {
    private val sha = "a".repeat(64)

    private fun body(url: Any?, sha256: Any?): String =
        org.json.JSONObject().put("data", org.json.JSONObject().put("url", url).put("sha256", sha256))
            .put("meta", org.json.JSONObject().put("serverTime", "2026-12-15T00:00:00Z")).toString()

    @Test
    fun `경로는 기기 ID 아래 shadow-model이다`() {
        assertEquals("/api/v1/devices/d1/shadow-model", ShadowModelApi.shadowModelPath("d1"))
    }

    @Test
    fun `200이면 URL과 sha256을 읽는다`() {
        val result = ShadowModelApi.classify(200, body("https://example.invalid/m?sig=x", sha))
        assertTrue(result is ShadowModelFetchResult.Received)
        result as ShadowModelFetchResult.Received
        assertEquals("https://example.invalid/m?sig=x", result.url)
        assertEquals(sha, result.sha256)
        // 로그에 찍혀도 URL이 남지 않습니다.
        assertTrue(!result.toString().contains("example.invalid"))
    }

    @Test
    fun `https가 아닌 URL이나 해시 형식이 틀린 200은 실패로 본다`() {
        assertEquals(ShadowModelFetchResult.Failed(200), ShadowModelApi.classify(200, body("http://example.invalid/m", sha)))
        assertEquals(ShadowModelFetchResult.Failed(200), ShadowModelApi.classify(200, body("https://example.invalid/m", sha.uppercase())))
        assertEquals(ShadowModelFetchResult.Failed(200), ShadowModelApi.classify(200, body("https://example.invalid/m", "abc")))
        assertEquals(ShadowModelFetchResult.Failed(200), ShadowModelApi.classify(200, "not json"))
    }

    @Test
    fun `404는 모델 없음, 401 DEVICE_TOKEN_REVOKED는 폐기, 그 밖은 실패다`() {
        val error = { code: String -> """{"error":{"code":"$code","message":"x"}}""" }
        assertEquals(ShadowModelFetchResult.NotAvailable, ShadowModelApi.classify(404, error("RESOURCE_NOT_FOUND")))
        assertEquals(ShadowModelFetchResult.TokenRevoked, ShadowModelApi.classify(401, error("DEVICE_TOKEN_REVOKED")))
        assertEquals(ShadowModelFetchResult.Failed(401), ShadowModelApi.classify(401, error("AUTH_TOKEN_INVALID")))
        assertEquals(ShadowModelFetchResult.Failed(503), ShadowModelApi.classify(503, ""))
    }

    @Test
    fun `내려받기는 https가 아닌 주소를 거절한다`() {
        val target = java.io.File.createTempFile("model", ".tmp")
        try {
            HttpShadowModelDownloader().download("http://example.invalid/m", target)
            throw AssertionError("거절해야 합니다")
        } catch (e: java.io.IOException) {
            assertTrue(!e.message.orEmpty().contains("example.invalid"))
        } finally {
            target.delete()
        }
    }
}
