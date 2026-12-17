package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.storage.DeviceCredentials
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.net.ServerSocket
import org.junit.Assert.assertEquals
import org.junit.Test

class DeviceConfigApiTest {
    @Test
    fun `응답을 받음·폐기·실패로 나눈다`() {
        assertEquals(ConfigFetchResult.Received("{}"), DeviceConfigApi.classify(200, "{}"))
        assertEquals(ConfigFetchResult.TokenRevoked, DeviceConfigApi.classify(401, """{"error":{"code":"DEVICE_TOKEN_REVOKED"}}"""))
        assertEquals(ConfigFetchResult.Failed(401), DeviceConfigApi.classify(401, """{"error":{"code":"AUTH_TOKEN_INVALID"}}"""))
        assertEquals(ConfigFetchResult.Failed(503), DeviceConfigApi.classify(503, "not json"))
        assertEquals(ConfigFetchResult.Failed(404), DeviceConfigApi.classify(404, ""))
    }

    @Test
    fun `기기 토큰과 앱 버전 헤더로 설정 경로를 부르고 서버가 꺼져 있으면 실패다`() {
        val port = ServerSocket(0).use { it.localPort }
        val credentials = DeviceCredentials("http://127.0.0.1:$port", "50000000-0000-4000-8000-000000000001", "device.token")
        val api = DeviceConfigApi("1.2.0")
        assertEquals(ConfigFetchResult.Failed(null), api.fetch(credentials))

        val seen = mutableMapOf<String, String?>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", port), 0)
        server.createContext("/api/v1/devices/") { exchange ->
            seen["method"] = exchange.requestMethod
            seen["path"] = exchange.requestURI.path
            seen["authorization"] = exchange.requestHeaders.getFirst("authorization")
            seen["x-app-version"] = exchange.requestHeaders.getFirst("x-app-version")
            val bytes = """{"data":{"configVersion":"abc"}}""".toByteArray()
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            assertEquals(ConfigFetchResult.Received("""{"data":{"configVersion":"abc"}}"""), api.fetch(credentials))
        } finally {
            server.stop(0)
        }
        assertEquals("GET", seen["method"])
        assertEquals("/api/v1/devices/50000000-0000-4000-8000-000000000001/config", seen["path"])
        assertEquals("Bearer device.token", seen["authorization"])
        assertEquals("1.2.0", seen["x-app-version"])
    }
}
