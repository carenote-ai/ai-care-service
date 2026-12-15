package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.shadow.ShadowModelStore
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import org.json.JSONException
import org.json.JSONObject

/** 섀도 모델 받기 API를 한 번 부른 결과(06장 3-9 "섀도 모델 받기", 이슈 #651) */
sealed interface ShadowModelFetchResult {
    /** 2xx. [url]은 유효 5분의 presigned URL이라 로그·이벤트에 남기지 않습니다. */
    class Received(val url: String, val sha256: String) : ShadowModelFetchResult {
        override fun toString(): String = "Received(sha256=$sha256)"
    }

    /** 404: 지금 설정에 모델이 없거나 서버가 URL을 만들 수 없음(로컬·시연) */
    data object NotAvailable : ShadowModelFetchResult

    /** 401 `DEVICE_TOKEN_REVOKED` */
    data object TokenRevoked : ShadowModelFetchResult

    /** 연결 실패, 5xx, 그 밖의 401, 형식이 틀린 응답. [status]가 `null`이면 서버에 닿지 못했거나 본문을 읽지 못함 */
    data class Failed(val status: Int?) : ShadowModelFetchResult
}

/** 모델 받기 URL을 한 번 받습니다. 시험에서는 가짜로 바꿉니다. */
fun interface ShadowModelTransport {
    fun fetch(credentials: DeviceCredentials): ShadowModelFetchResult
}

/** presigned URL의 파일을 [target]에 받습니다. 실패하면 [IOException]. 시험에서는 가짜로 바꿉니다. */
fun interface ShadowModelDownloader {
    fun download(url: String, target: File)
}

/**
 * `GET {serverUrl}/api/v1/devices/{deviceId}/shadow-model`(06장 3-9). 헤더와 제한시간은 [DeviceConfigApi]와 같습니다.
 * 응답의 URL과 토큰은 로그에 남기지 않습니다.
 */
class ShadowModelApi(private val appVersion: String) : ShadowModelTransport {
    override fun fetch(credentials: DeviceCredentials): ShadowModelFetchResult = try {
        val connection = URI(credentials.serverUrl + shadowModelPath(credentials.deviceId)).toURL().openConnection() as HttpURLConnection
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
        ShadowModelFetchResult.Failed(null)
    } catch (e: IllegalArgumentException) {
        ShadowModelFetchResult.Failed(null)
    }

    companion object {
        fun shadowModelPath(deviceId: String): String = "/api/v1/devices/$deviceId/shadow-model"

        /**
         * 2xx는 `data.url`(https만)과 `data.sha256`(소문자 hex 64자, contracts `DeviceShadowModelResponse`)을 읽습니다. 형식이 틀리면 실패입니다.
         * 404는 모델 없음, 401 `DEVICE_TOKEN_REVOKED`는 폐기, 그 밖은 실패입니다.
         */
        fun classify(status: Int, text: String): ShadowModelFetchResult {
            if (status in HttpURLConnection.HTTP_OK until HttpURLConnection.HTTP_MULT_CHOICE) {
                val data = try {
                    JSONObject(text).optJSONObject("data")
                } catch (e: JSONException) {
                    null
                } ?: return ShadowModelFetchResult.Failed(status)
                val url = data.opt("url")
                val sha256 = data.opt("sha256")
                if (url !is String || !url.startsWith(HTTPS_PREFIX) || sha256 !is String || !ShadowModelStore.SHA256.matches(sha256)) {
                    return ShadowModelFetchResult.Failed(status)
                }
                return ShadowModelFetchResult.Received(url, sha256)
            }
            if (status == HttpURLConnection.HTTP_NOT_FOUND) return ShadowModelFetchResult.NotAvailable
            val code = try {
                JSONObject(text).optJSONObject("error")?.optString("code")
            } catch (e: JSONException) {
                null
            }
            return if (status == HttpURLConnection.HTTP_UNAUTHORIZED && code == "DEVICE_TOKEN_REVOKED") {
                ShadowModelFetchResult.TokenRevoked
            } else {
                ShadowModelFetchResult.Failed(status)
            }
        }

        private const val HTTPS_PREFIX = "https://"
    }
}

/**
 * presigned URL에서 파일을 받습니다. 기기 토큰은 싣지 않습니다(URL 자체가 권한). https만 받고, [MAX_BYTES]보다 크면 멈춥니다.
 * URL은 로그·예외 글에 남기지 않습니다.
 */
class HttpShadowModelDownloader : ShadowModelDownloader {
    override fun download(url: String, target: File) {
        if (!url.startsWith("https://")) throw IOException("https가 아닌 주소입니다.")
        val connection = try {
            URI(url).toURL().openConnection() as HttpURLConnection
        } catch (e: IllegalArgumentException) {
            throw IOException("주소 형식이 다릅니다.")
        }
        try {
            connection.requestMethod = "GET"
            connection.useCaches = false
            connection.instanceFollowRedirects = false
            connection.connectTimeout = DeviceEventApi.CONNECT_TIMEOUT_MS
            connection.readTimeout = DeviceEventApi.READ_TIMEOUT_MS
            val status = connection.responseCode
            if (status != HttpURLConnection.HTTP_OK) throw IOException("모델을 받지 못했습니다: $status")
            connection.inputStream.use { input ->
                target.outputStream().use { output ->
                    val buffer = ByteArray(BUFFER_BYTES)
                    var total = 0L
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        total += read
                        if (total > MAX_BYTES) throw IOException("모델 파일이 너무 큽니다.")
                        output.write(buffer, 0, read)
                    }
                }
            }
        } finally {
            connection.disconnect()
        }
    }

    private companion object {
        const val BUFFER_BYTES = 8192 // 숫자 허용: 받기 버퍼 크기(설정값 아님)

        /** 받을 파일 크기 상한. 모델은 FP32 378,192바이트(명세 03 F-DET-02)이고, 잘못된 주소에서 큰 파일을 받아 저장소를 채우지 않게 막는 값입니다. */
        const val MAX_BYTES = 16L * 1024 * 1024 // 숫자 허용: 받을 파일 크기 상한 16MiB(설정 키 없음, PR 본문)
    }
}
