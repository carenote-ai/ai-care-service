package cloud.carenoteai.detect.api

import org.json.JSONException
import org.json.JSONObject

/**
 * QR에 든 내용(`DeviceRegistrationQrPayload`, packages/contracts). 서버 주소와 등록 코드만 있습니다.
 * - `serverUrl`은 https 출처(`https://호스트[:포트]`, 경로 없음)만 받습니다.
 * - 개발 빌드만 `localhost`·`127.0.0.1`·`10.0.2.2`의 http 출처도 받습니다(debug `network_security_config.xml`의 허용 주소와 같게 유지).
 *   그 밖의 http 주소는 요청이 막히므로 QR 단계에서 받지 않습니다(계약은 https만 — PR 본문 확인 필요).
 * - `code`는 1~128자입니다. 다른 키가 있으면 받지 않습니다(계약이 strict).
 */
data class QrPayload(val serverUrl: String, val code: String) {
    companion object {
        private const val CODE_MAX_LENGTH = 128 // 숫자 허용: 계약 DeviceRegistrationCodeText의 길이 상한
        private val HTTPS_ORIGIN = Regex("""^https://[^/?#@\s]+$""")
        private val HTTP_ORIGIN = Regex("""^http://(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$""") // 숫자 허용: 로컬 개발 주소 목록
        private val ALLOWED_KEYS = setOf("serverUrl", "code")

        /** 형식이 맞지 않으면 `null`. */
        fun parse(text: String, allowCleartext: Boolean): QrPayload? {
            val json = try {
                JSONObject(text)
            } catch (e: JSONException) {
                return null
            }
            if (json.keys().asSequence().any { it !in ALLOWED_KEYS }) {
                return null
            }
            val serverUrl = json.opt("serverUrl") as? String ?: return null
            val code = json.opt("code") as? String ?: return null
            val isOriginOk = HTTPS_ORIGIN.matches(serverUrl) || (allowCleartext && HTTP_ORIGIN.matches(serverUrl))
            if (!isOriginOk || code.isEmpty() || code.length > CODE_MAX_LENGTH) {
                return null
            }
            return QrPayload(serverUrl, code)
        }
    }
}
