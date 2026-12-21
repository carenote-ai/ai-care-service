package cloud.carenoteai.detect.api

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import org.json.JSONException
import org.json.JSONObject

/** 등록 응답(`DeviceRegistrationResponse`). 이름·주소는 설치 확인 화면에만 넘기고 저장하지 않습니다. */
data class DeviceRegistration(
    val deviceId: String,
    val deviceToken: String,
    val location: String,
    val label: String,
    val recipientName: String,
    val recipientAddressRegion: String,
)

sealed interface RegistrationResult {
    data class Success(val registration: DeviceRegistration) : RegistrationResult

    /** 서버가 오류로 답함. [code]는 `packages/contracts/errors`의 코드(예: `REGISTRATION_CODE_USED`) */
    data class Rejected(val code: String?) : RegistrationResult

    /** 서버에 닿지 못했거나 응답을 읽지 못함 */
    data object NetworkError : RegistrationResult
}

/**
 * 등록 코드 교환 `POST {serverUrl}/api/v1/devices` (F-DEV-02, 이슈 #96). 요청은 `DeviceRegistrationRequest`(`code`, `fcmToken`, `appVersion`)입니다.
 * 코드·토큰·응답 본문은 로그에 남기지 않습니다. 연결·읽기 제한시간은 설정 키가 없어 시스템 기본값을 씁니다(PR 본문).
 */
class DeviceRegistrationApi {
    fun register(serverUrl: String, code: String, fcmToken: String?, appVersion: String): RegistrationResult {
        val body = requestBody(code, fcmToken, appVersion)
        return try {
            val connection = URI("$serverUrl$DEVICES_PATH").toURL().openConnection() as HttpURLConnection
            try {
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.useCaches = false
                connection.setRequestProperty("content-type", "application/json; charset=utf-8")
                connection.setRequestProperty("accept", "application/json")
                connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                val status = connection.responseCode
                val stream = if (status in HttpURLConnection.HTTP_OK until HttpURLConnection.HTTP_MULT_CHOICE) connection.inputStream else connection.errorStream
                val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
                parseResponse(status, text)
            } finally {
                connection.disconnect()
            }
        } catch (e: IOException) {
            RegistrationResult.NetworkError
        } catch (e: IllegalArgumentException) {
            RegistrationResult.NetworkError
        }
    }

    companion object {
        const val DEVICES_PATH = "/api/v1/devices"

        /** contracts `DeviceRegistrationRequest`. FCM 토큰을 못 받았으면 `null`로 보냅니다(이슈 #1004). */
        fun requestBody(code: String, fcmToken: String?, appVersion: String): String = JSONObject()
            .put("code", code)
            .put("fcmToken", fcmToken ?: JSONObject.NULL)
            .put("appVersion", appVersion)
            .toString()

        /** 응답을 읽습니다. 201이면 `data`, 그 밖에는 `error.code`를 봅니다. */
        fun parseResponse(status: Int, text: String): RegistrationResult = try {
            val root = JSONObject(text)
            if (status == HttpURLConnection.HTTP_CREATED) {
                val data = root.getJSONObject("data")
                val recipient = data.getJSONObject("recipient")
                RegistrationResult.Success(
                    DeviceRegistration(
                        deviceId = data.getString("deviceId"),
                        deviceToken = data.getString("deviceToken"),
                        location = data.getString("location"),
                        label = data.getString("label"),
                        recipientName = recipient.getString("name"),
                        recipientAddressRegion = recipient.getString("addressRegion"),
                    ),
                )
            } else {
                RegistrationResult.Rejected(root.optJSONObject("error")?.optString("code")?.takeIf { it.isNotEmpty() })
            }
        } catch (e: JSONException) {
            RegistrationResult.NetworkError
        }
    }
}
