package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.storage.DeviceCredentials
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import org.json.JSONException
import org.json.JSONObject

/** 감지 설정을 한 번 받은 결과(02 F-DEV-06, 06장 3-9) */
sealed interface ConfigFetchResult {
    /** 2xx. 본문을 읽고 저장하는 일은 [cloud.carenoteai.detect.config.DeviceConfigRepository.accept]가 합니다. */
    data class Received(val body: String) : ConfigFetchResult

    /** 401 `DEVICE_TOKEN_REVOKED`. 감지 이벤트 전송(#112)과 같은 폐기 처리를 탑니다(02 F-DEV-05). */
    data object TokenRevoked : ConfigFetchResult

    /** 연결 실패, 5xx, 그 밖의 401 등. 마지막 설정을 그대로 쓰고 다음 받기 때 다시 시도합니다. [status]가 `null`이면 서버에 닿지 못함 */
    data class Failed(val status: Int?) : ConfigFetchResult
}

/** 설정을 한 번 받습니다. 시험에서는 가짜로 바꿉니다. */
fun interface DeviceConfigTransport {
    fun fetch(credentials: DeviceCredentials): ConfigFetchResult
}

/**
 * `GET {serverUrl}/api/v1/devices/{deviceId}/config` (06장 3-9, 이슈 #627 할 일 3번). 헤더와 제한시간은 [DeviceEventApi]와 같습니다.
 * 응답 본문(위치 라벨이 있음)과 토큰은 로그에 남기지 않습니다.
 */
class DeviceConfigApi(private val appVersion: String) : DeviceConfigTransport {
    override fun fetch(credentials: DeviceCredentials): ConfigFetchResult = try {
        val connection = URI(credentials.serverUrl + configPath(credentials.deviceId)).toURL().openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "GET"
            connection.useCaches = false
            connection.connectTimeout = DeviceEventApi.CONNECT_TIMEOUT_MS
            connection.readTimeout = DeviceEventApi.READ_TIMEOUT_MS
            connection.setRequestProperty("accept", "application/json")
            connection.setRequestProperty("authorization", credentials.authorizationHeader)
            connection.setRequestProperty("x-app-version", appVersion)
            val status = connection.responseCode
            val stream = if (status in HttpURLConnection.HTTP_OK until HttpURLConnection.HTTP_MULT_CHOICE) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            classify(status, text)
        } finally {
            connection.disconnect()
        }
    } catch (e: IOException) {
        ConfigFetchResult.Failed(null)
    } catch (e: IllegalArgumentException) {
        ConfigFetchResult.Failed(null)
    }

    companion object {
        fun configPath(deviceId: String): String = "/api/v1/devices/$deviceId/config"

        /** 2xx는 본문을 넘기고, 401 `DEVICE_TOKEN_REVOKED`만 폐기로 봅니다. 그 밖은 실패입니다. */
        fun classify(status: Int, text: String): ConfigFetchResult {
            if (status in HttpURLConnection.HTTP_OK until HttpURLConnection.HTTP_MULT_CHOICE) {
                return ConfigFetchResult.Received(text)
            }
            val code = try {
                JSONObject(text).optJSONObject("error")?.optString("code")
            } catch (e: JSONException) {
                null
            }
            return if (status == HttpURLConnection.HTTP_UNAUTHORIZED && code == "DEVICE_TOKEN_REVOKED") {
                ConfigFetchResult.TokenRevoked
            } else {
                ConfigFetchResult.Failed(status)
            }
        }
    }
}
