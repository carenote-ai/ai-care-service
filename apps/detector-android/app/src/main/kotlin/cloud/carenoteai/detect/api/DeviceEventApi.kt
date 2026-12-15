package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.storage.DeviceCredentials
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import org.json.JSONException
import org.json.JSONObject

/** 감지 이벤트 한 번 보낸 결과(03 F-DET-03, 06장 3-1). 다시 보낼지는 [EventSendResult]의 종류로 정합니다. */
sealed interface EventSendResult {
    /**
     * 서버가 받음(처음 201, 같은 `eventId`를 다시 받으면 200과 처음 응답). 보관함에서 지웁니다.
     * 낙상이면 [incidentId]와 사건 모드 시작 지시([isIncidentMode])가 옵니다. 사건 모드는 #122가 씁니다.
     * [serverTime]은 응답의 `meta.serverTime`(서버 시각, 06장 1)입니다. heartbeat가 기기 시각과의 차이를 셉니다(#118). 없으면 `null`
     */
    data class Accepted(val incidentId: String?, val isIncidentMode: Boolean, val serverTime: String? = null) : EventSendResult

    /** 다시 보내도 받지 않을 기록(400 `VALIDATION_FAILED`, 409 `RECIPIENT_NOT_ACTIVE`·`EVENT_TOO_OLD`). 보관함에서 지웁니다(부록 B 189번). */
    data class Rejected(val status: Int, val code: String) : EventSendResult

    /** 401 `DEVICE_TOKEN_REVOKED`. 감지를 멈추고 보관함을 지운 뒤 다시 등록합니다(02 F-DEV-05, G-54). */
    data object TokenRevoked : EventSendResult

    /** 연결 실패, 5xx, 그 밖의 401 등. 같은 `eventId`로 간격을 늘려 가며 다시 보냅니다. [status]가 `null`이면 서버에 닿지 못함 */
    data class RetryLater(val status: Int?) : EventSendResult
}

/** 이벤트 본문 하나를 서버에 보냅니다. 시험에서는 가짜로 바꿉니다. */
fun interface DeviceEventTransport {
    fun send(credentials: DeviceCredentials, body: String): EventSendResult
}

/**
 * `POST {serverUrl}/api/v1/devices/{deviceId}/events` (06장 3-1). 서버 주소와 기기 토큰은 등록 QR·등록 응답으로 받은 값입니다.
 * 본문·토큰·응답은 로그에 남기지 않습니다(좌표가 실림).
 */
class DeviceEventApi(private val appVersion: String) : DeviceEventTransport {
    override fun send(credentials: DeviceCredentials, body: String): EventSendResult = try {
        val connection = URI(credentials.serverUrl + eventsPath(credentials.deviceId)).toURL().openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.useCaches = false
            // 연결이 매달려 재전송이 멈추지 않게 제한시간을 둡니다. 설정 키가 없어 여기에 둡니다(PR 본문 "확인이 필요한 점").
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.setRequestProperty("content-type", "application/json; charset=utf-8")
            connection.setRequestProperty("accept", "application/json")
            connection.setRequestProperty("authorization", credentials.authorizationHeader)
            connection.setRequestProperty("x-app-version", appVersion)
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val stream = if (status in HttpURLConnection.HTTP_OK until HttpURLConnection.HTTP_MULT_CHOICE) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            classify(status, text)
        } finally {
            connection.disconnect()
        }
    } catch (e: IOException) {
        EventSendResult.RetryLater(null)
    } catch (e: IllegalArgumentException) {
        EventSendResult.RetryLater(null)
    }

    companion object {
        /** 연결 제한시간. 설정 받기([DeviceConfigApi])도 같은 값을 씁니다. */
        internal const val CONNECT_TIMEOUT_MS = 10_000 // 숫자 허용: 연결 제한시간. 설정 키 없음(PR 본문)

        /** 읽기 제한시간. 설정 받기([DeviceConfigApi])도 같은 값을 씁니다. */
        internal const val READ_TIMEOUT_MS = 15_000 // 숫자 허용: 읽기 제한시간. 설정 키 없음(PR 본문)
        private const val HTTP_CONFLICT = 409 // 숫자 허용: HTTP 상태 코드

        /** 보관함에서 지우는 오류 코드(03 F-DET-03, 부록 B 189번). 상태 코드와 함께 봅니다. */
        private val DROP_CODES = mapOf(
            HttpURLConnection.HTTP_BAD_REQUEST to setOf("VALIDATION_FAILED"),
            HTTP_CONFLICT to setOf("RECIPIENT_NOT_ACTIVE", "EVENT_TOO_OLD"),
        )

        fun eventsPath(deviceId: String): String = "/api/v1/devices/$deviceId/events"

        /**
         * 응답을 다시 보낼지로 나눕니다. 명세가 정한 코드만 지우고, 모르는 응답은 낙상 기록을 잃지 않게 다시 보냅니다.
         * 2xx는 본문을 읽지 못해도 서버가 받은 것으로 봅니다(같은 `eventId`를 다시 보내면 서버가 처음 응답을 돌려줌).
         */
        fun classify(status: Int, text: String): EventSendResult {
            val root = try {
                JSONObject(text)
            } catch (e: JSONException) {
                null
            }
            if (status in HttpURLConnection.HTTP_OK until HttpURLConnection.HTTP_MULT_CHOICE) {
                val data = root?.optJSONObject("data")
                return EventSendResult.Accepted(
                    incidentId = data?.takeUnless { it.isNull("incidentId") }?.optString("incidentId")?.takeIf { it.isNotEmpty() },
                    isIncidentMode = data?.optBoolean("incidentMode", false) ?: false,
                    serverTime = root?.optJSONObject("meta")?.optString("serverTime")?.takeIf { it.isNotEmpty() },
                )
            }
            val code = root?.optJSONObject("error")?.optString("code")?.takeIf { it.isNotEmpty() }
            return when {
                status == HttpURLConnection.HTTP_UNAUTHORIZED && code == "DEVICE_TOKEN_REVOKED" -> EventSendResult.TokenRevoked
                code != null && DROP_CODES[status]?.contains(code) == true -> EventSendResult.Rejected(status, code)
                else -> EventSendResult.RetryLater(status)
            }
        }
    }
}
