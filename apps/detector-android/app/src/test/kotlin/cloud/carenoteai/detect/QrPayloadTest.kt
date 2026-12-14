package cloud.carenoteai.detect

import cloud.carenoteai.detect.api.QrPayload
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QrPayloadTest {
    private val code = "a".repeat(43)

    @Test
    fun `https 출처와 코드만 받는다`() {
        assertEquals(
            QrPayload("https://api.example.test", code),
            QrPayload.parse("""{"serverUrl":"https://api.example.test","code":"$code"}""", allowCleartext = false),
        )
        assertEquals(
            QrPayload("https://api.example.test:8443", code),
            QrPayload.parse("""{"serverUrl":"https://api.example.test:8443","code":"$code"}""", allowCleartext = false),
        )
    }

    @Test
    fun `경로·쿼리·계정이 붙은 주소와 다른 키는 받지 않는다`() {
        listOf(
            """{"serverUrl":"https://api.example.test/api/v1","code":"$code"}""",
            """{"serverUrl":"https://api.example.test?x=1","code":"$code"}""",
            """{"serverUrl":"https://user@api.example.test","code":"$code"}""",
            """{"serverUrl":"https://api.example.test","code":"$code","name":"가상"}""",
            """{"serverUrl":"https://api.example.test"}""",
            """{"serverUrl":"https://api.example.test","code":""}""",
            """{"serverUrl":"https://api.example.test","code":"${"a".repeat(129)}"}""",
            "not json",
        ).forEach { assertNull(it, QrPayload.parse(it, allowCleartext = true)) }
    }

    @Test
    fun `http 주소는 개발 빌드에서만 받는다`() {
        val text = """{"serverUrl":"http://10.0.2.2:3000","code":"$code"}"""
        assertNull(QrPayload.parse(text, allowCleartext = false))
        assertEquals(QrPayload("http://10.0.2.2:3000", code), QrPayload.parse(text, allowCleartext = true))
    }

    @Test
    fun `개발 빌드도 로컬 주소가 아닌 http 주소는 받지 않는다`() {
        listOf("http://192.168.0.5:3000", "http://example.test", "http://localhost.example.test", "http://10.0.2.20").forEach {
            assertNull(it, QrPayload.parse("""{"serverUrl":"$it","code":"$code"}""", allowCleartext = true))
        }
        listOf("http://localhost:3000", "http://127.0.0.1:3000", "http://10.0.2.2").forEach {
            assertEquals(QrPayload(it, code), QrPayload.parse("""{"serverUrl":"$it","code":"$code"}""", allowCleartext = true))
        }
    }
}
