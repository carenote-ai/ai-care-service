package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.storage.DeviceCredentials
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import org.json.JSONException
import org.json.JSONObject

/** 바닥 기준선을 한 번 저장한 결과(02 F-DEV-03, 06장 2-3) */
sealed interface CalibrationResult {
    /** 2xx. 서버가 저장한 값 */
    data class Saved(val floorLineY: Double) : CalibrationResult

    /** 401 `DEVICE_TOKEN_REVOKED`. 설치 확인 화면이 다시 등록으로 보냅니다(02 F-DEV-05). */
    data object TokenRevoked : CalibrationResult

    /** 연결 실패, 400, 5xx 등. 저장하지 못했으므로 화면이 다시 시도하게 합니다. [status]가 `null`이면 서버에 닿지 못함 */
    data class Failed(val status: Int?) : CalibrationResult
}

/** 바닥 기준선을 한 번 저장합니다. 시험에서는 가짜로 바꿉니다. */
fun interface DeviceCalibrationTransport {
    fun save(credentials: DeviceCredentials, floorLineY: Double): CalibrationResult
}

/**
 * `PUT {serverUrl}/api/v1/devices/{deviceId}/calibration` (06장 2-3, contracts `DeviceCalibrationRequest`). 헤더와 제한시간은 [DeviceEventApi]와 같습니다.
 * 요청 본문은 `{ "floorLineY": 0~1 }`이고 화면 높이에 대한 비율입니다. 토큰은 로그에 남기지 않습니다.
 */
class DeviceCalibrationApi(private val appVersion: String) : DeviceCalibrationTransport {
    override fun save(credentials: DeviceCredentials, floorLineY: Double): CalibrationResult = try {
        val connection = URI(credentials.serverUrl + calibrationPath(credentials.deviceId)).toURL().openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "PUT"
            connection.doOutput = true
            connection.useCaches = false
            connection.connectTimeout = DeviceEventApi.CONNECT_TIMEOUT_MS
            connection.readTimeout = DeviceEventApi.READ_TIMEOUT_MS
            connection.setRequestProperty("content-type", "application/json; charset=utf-8")
            connection.setRequestProperty("accept", "application/json")
            connection.setRequestProperty("authorization", credentials.authorizationHeader)
            connection.setRequestProperty("x-app-version", appVersion)
            connection.outputStream.use { it.write(body(floorLineY).toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val stream = if (status in HttpURLConnection.HTTP_OK until HttpURLConnection.HTTP_MULT_CHOICE) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            classify(status, text)
        } finally {
            connection.disconnect()
        }
    } catch (e: IOException) {
        CalibrationResult.Failed(null)
    } catch (e: IllegalArgumentException) {
        CalibrationResult.Failed(null)
    }

    companion object {
        fun calibrationPath(deviceId: String): String = "/api/v1/devices/$deviceId/calibration"

        fun body(floorLineY: Double): String = JSONObject().put("floorLineY", floorLineY).toString()

        /** 2xx는 `data.floorLineY`를 읽고(없으면 저장 못 한 것으로 봄), 401 `DEVICE_TOKEN_REVOKED`만 폐기로 봅니다. */
        fun classify(status: Int, text: String): CalibrationResult {
            val root = try {
                JSONObject(text)
            } catch (e: JSONException) {
                null
            }
            if (status in HttpURLConnection.HTTP_OK until HttpURLConnection.HTTP_MULT_CHOICE) {
                val saved = root?.optJSONObject("data")?.opt("floorLineY") as? Number ?: return CalibrationResult.Failed(status)
                return CalibrationResult.Saved(saved.toDouble())
            }
            val code = root?.optJSONObject("error")?.optString("code")
            return if (status == HttpURLConnection.HTTP_UNAUTHORIZED && code == "DEVICE_TOKEN_REVOKED") {
                CalibrationResult.TokenRevoked
            } else {
                CalibrationResult.Failed(status)
            }
        }
    }
}
