package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.realtime.DeviceState
import cloud.carenoteai.detect.realtime.WsMessages
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import org.json.JSONException
import org.json.JSONObject

/** 상태 조회에 싣는 자세 요약(03 F-ESC-11, 06장 2-3). 서버 `PostureSummary`와 같은 값입니다. 좌표는 싣지 않습니다. */
enum class PostureSummary { LYING, SIT_OR_STAND, NOT_VISIBLE }

/**
 * 사건 모드의 상태 조회가 싣는 자세 요약과 재확인 요청 번호·순번(contracts `DeviceStateQuery`).
 * 재확인 중이 아니면 [recheckRequestId]는 `null`이고 쿼리에 싣지 않습니다. 순번은 같은 폰의 좌표와 이어 셉니다(부록 B 270번).
 */
data class PostureSummaryReport(val posture: PostureSummary, val recheckRequestId: String?, val seq: Int)

/** 상태 조회를 한 번 부른 결과(03 F-DET-07 4번, 06장 2-3) */
sealed interface StateFetchResult {
    /** 2xx이고 `data.incidentMode`를 읽음 */
    data class Received(val state: DeviceState) : StateFetchResult

    /** 401 `DEVICE_TOKEN_REVOKED`. 감지 이벤트 전송(#112)과 같은 폐기 처리를 탑니다(02 F-DEV-05). */
    data object TokenRevoked : StateFetchResult

    /**
     * 409 `RECHECK_DATA_REJECTED`: 재확인 중 자세 요약의 요청 번호나 순번이 맞지 않음(F-ESC-11). 서버에는 닿았고, 서버가 새 요청 번호를 냈을 수 있습니다.
     * 요약 없이 다시 조회해 새 번호를 받은 뒤 한 번 더 보냅니다([StatePoller]).
     */
    data object Rejected : StateFetchResult

    /** 연결 실패, 5xx, 읽지 못한 본문 등. [status]가 `null`이면 서버에 닿지 못함 */
    data class Failed(val status: Int?) : StateFetchResult
}

/** 상태를 한 번 조회합니다. 시험에서는 가짜로 바꿉니다. */
fun interface DeviceStateTransport {
    fun fetch(credentials: DeviceCredentials): StateFetchResult

    /** 자세 요약을 쿼리에 싣고 조회합니다. 요약을 싣지 않는 구현(시험의 가짜)은 [fetch]와 같습니다. */
    fun fetch(credentials: DeviceCredentials, summary: PostureSummaryReport?): StateFetchResult = fetch(credentials)
}

/**
 * `GET {serverUrl}/api/v1/devices/{deviceId}/state` (06장 2-3, 이슈 #122 할 일 3·7번). 헤더와 제한시간은 [DeviceEventApi]와 같습니다.
 * 사건 모드에서는 쿼리에 자세 요약(`posture`)과, 재확인 중이면 요청 번호(`recheckRequestId`)·순번(`seq`)을 싣습니다(F-ESC-11, 이슈 #177). 좌표는 싣지 않습니다.
 * 응답 형식은 contracts `DeviceStateResponse`, 쿼리는 `DeviceStateQuery`입니다. 토큰은 로그에 남기지 않습니다.
 */
class DeviceStateApi(private val appVersion: String) : DeviceStateTransport {
    override fun fetch(credentials: DeviceCredentials): StateFetchResult = fetch(credentials, null)

    override fun fetch(credentials: DeviceCredentials, summary: PostureSummaryReport?): StateFetchResult = try {
        val connection = URI(credentials.serverUrl + statePath(credentials.deviceId) + query(summary)).toURL().openConnection() as HttpURLConnection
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
        StateFetchResult.Failed(null)
    } catch (e: IllegalArgumentException) {
        StateFetchResult.Failed(null)
    }

    companion object {
        fun statePath(deviceId: String): String = "/api/v1/devices/$deviceId/state"

        /** 자세 요약의 쿼리 문자열. 요약이 없으면 비어 있습니다. 값은 모두 영문자·숫자·`-`·`_`라 인코딩이 필요 없습니다. */
        fun query(summary: PostureSummaryReport?): String {
            if (summary == null) return ""
            val id = summary.recheckRequestId?.let { "&recheckRequestId=$it" }.orEmpty()
            return "?posture=${summary.posture.name}$id&seq=${summary.seq}"
        }

        /** 2xx는 `data`를 읽고, 401 `DEVICE_TOKEN_REVOKED`만 폐기로 봅니다. `incidentMode`가 불리언이 아니면 실패로 봅니다. */
        fun classify(status: Int, text: String): StateFetchResult {
            val root = try {
                JSONObject(text)
            } catch (e: JSONException) {
                null
            }
            if (status in HttpURLConnection.HTTP_OK until HttpURLConnection.HTTP_MULT_CHOICE) {
                val data = root?.optJSONObject("data") ?: return StateFetchResult.Failed(status)
                val isIncidentMode = data.opt("incidentMode") as? Boolean ?: return StateFetchResult.Failed(status)
                return StateFetchResult.Received(
                    DeviceState(
                        isIncidentMode = isIncidentMode,
                        incidentId = data.textOrNull("incidentId"),
                        recheckRequestId = data.textOrNull("recheckRequestId"),
                        // 이 칸이 없는 옛 서버 응답은 거짓(회복 확인 기준을 켜지 않음)으로 읽습니다.
                        isRecoveryPending = data.opt("recoveryPending") as? Boolean ?: false,
                        stream = WsMessages.streamInstruction(data.optJSONObject("stream")),
                    ),
                )
            }
            val code = root?.optJSONObject("error")?.optString("code")
            return when {
                status == HttpURLConnection.HTTP_UNAUTHORIZED && code == "DEVICE_TOKEN_REVOKED" -> StateFetchResult.TokenRevoked
                status == HttpURLConnection.HTTP_CONFLICT && code == "RECHECK_DATA_REJECTED" -> StateFetchResult.Rejected
                else -> StateFetchResult.Failed(status)
            }
        }

        private fun JSONObject.textOrNull(key: String): String? = takeUnless { it.isNull(key) }?.optString(key)?.takeIf { it.isNotEmpty() }
    }
}
