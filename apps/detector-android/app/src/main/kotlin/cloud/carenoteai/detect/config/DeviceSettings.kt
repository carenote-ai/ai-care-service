package cloud.carenoteai.detect.config

import cloud.carenoteai.detect.shadow.ShadowModelStore
import org.json.JSONException
import org.json.JSONObject

/**
 * 서버 설정 응답 하나(`GET /devices/{deviceId}/config`, 02 F-DEV-06, 06장 3-9, contracts `DeviceConfigResponse`).
 * 판정 값([device], [rules])과 [configVersion]은 언제나 같은 응답에서 온 짝입니다. 한쪽만 바꾸는 길이 없습니다.
 *
 * - [configVersion]은 서버가 감지 값으로 만든 값(해시 12자)이고 앱은 이벤트에 그대로 싣기만 합니다(06장 3-1, 03 F-DET-03).
 * - 취침 시간대(`recipient.sleepStart`·`sleepEnd`)와 `meta.serverTime`은 낙상 점수의 시간대 맥락에 씁니다([timeContext], 이슈 #629).
 * - 판정에 쓰지 않고 받아만 두는 값(바닥 기준선, 영상 송출 동의)은
 *   [text]에 그대로 있습니다(이슈 #627 할 일 9번). "데모 모드 허용"은 [isDemoModeAllowed]로 읽습니다(#162). 응답에는 대상자 이름·주소가 없습니다.
 * - [text]에는 위치 라벨이 있으므로 로그에 남기지 않습니다.
 */
class DeviceSettings private constructor(
    val configVersion: String,
    val device: DeviceConfig,
    val rules: DetectionRules,
    /** 장시간 누움 판정 값(`detection.lying`, 03 F-DET-04, 이슈 #175) */
    val lying: LyingRules,
    /**
     * 이 카메라가 침실인지(`device.location == BEDROOM`, 06장 3-9). 칸이 없거나 문자열이 아니면 `null`(모름)이고,
     * 누움 판정은 침실 여부가 필요한 기준만 건너뜁니다. 이 값 때문에 설정 전체를 버리지는 않습니다.
     */
    val isBedroom: Boolean?,
    /**
     * 바닥 기준선(`device.floorLineY`, 화면 높이 비율 0~1, 02 F-DEV-03). 아직 맞추지 않았거나 범위 밖이면 `null`이고 누움 판정의 바닥 기준만 건너뜁니다(G-09).
     * 설정 버전이 바뀌지 않아도 이 값은 바뀝니다(`DT-030`에서 저장하면 다음 설정 받기부터 내려옵니다).
     */
    val floorLineY: Double?,
    /** 감지 앱 최소 지원 버전(`주.부.수`). 비어 있으면 `null`이고 검사하지 않습니다(F-DEV-06 4번). */
    val minSupportedAppVersion: String?,
    /**
     * 감지 앱이 써야 할 섀도 낙상 모델의 SHA-256(`detection.shadow.modelSha256`, 06장 3-9, 이슈 #651). 판정에는 쓰지 않습니다.
     * 칸이 없거나(이 칸을 주기 전의 서버) `null`이면 `null`입니다. 형식이 틀려도 설정 전체를 버리지 않고 `null`로 읽습니다(판정 값이 우선).
     */
    val shadowModelSha256: String?,
    /**
     * 기록 전용 메시지(`SHADOW_FALL_RECORD`) 기준값(`detection.shadow`의 `record*`, 03 F-DET-02, 이슈 #596). 판정에는 쓰지 않습니다.
     * 하나라도 없거나 형식이 틀리면 `null`이고 기록 전용 메시지를 보내지 않습니다. 이 값 때문에 설정 전체를 버리지 않습니다.
     */
    val shadowRecord: ShadowRecordRules?,
    /**
     * 취침 시간대와 서버 시각과의 차이(02 F-DEV-04 "기기 시각", 06장 3-9). 이 응답의 `recipient`와 `meta.serverTime`, 응답을 받은 때의 기기 시각에서 만듭니다.
     * 하나라도 없거나 형식이 틀리면 `null`이고, 판정은 시간대 가점을 더하지 않고 `isSleepHours`를 싣지 않습니다. 이 값 때문에 설정 전체를 버리지는 않습니다.
     */
    val timeContext: TimeContext?,
    /**
     * "데모 모드 허용"(`device.isDemoModeAllowed`, 03 F-DET-08, #162). 켜져 있을 때만 `DT-090`을 엽니다. 판정에는 쓰지 않습니다.
     * 칸이 없거나 불리언이 아니면 거짓으로 읽습니다(데모를 열지 않는 쪽). 이 값 때문에 설정 전체를 버리지는 않습니다.
     */
    val isDemoModeAllowed: Boolean,
    /**
     * 대상자가 운영 중인지(`recipient.status == ACTIVE`, 02 F-DEV-06 2번, 부록 B 356번, #958). 거짓이면 `DT-040`이 "운영 준비 중"을 보입니다.
     * 판정에는 쓰지 않습니다(운영 전 낙상은 서버가 409 `RECIPIENT_NOT_ACTIVE`로 거부). 칸이 없으면(이 칸을 주기 전의 서버) 운영 중으로 읽습니다(contracts와 같음).
     * 문자열이 아닌 값도 운영 중으로 읽어 설정 전체를 버리지 않습니다.
     */
    val isRecipientActive: Boolean,
    /** 응답을 받은 때의 기기 시각(1970년부터의 밀리초). 모르면 `null`. 저장소가 응답과 함께 둡니다([DeviceConfigRepository]). */
    val receivedAtEpochMs: Long?,
    /** 받은 응답 본문 그대로. 저장소에 이 글을 두고, 다시 켤 때 [parse]로 읽습니다. */
    val text: String,
) {
    /** 앱 버전이 최소 지원 버전보다 낮은지. 낮아도 감지는 멈추지 않고 `DT-050`에 "업데이트 필요"를 보이는 데만 씁니다(05장 `DT-050`). */
    fun isUpdateNeeded(appVersion: String): Boolean = AppVersion.isBelow(appVersion, minSupportedAppVersion)

    companion object {
        /** 설정 버전 글자 수 상한(contracts `DeviceConfigVersion`) */
        private const val VERSION_MAX_LENGTH = 64 // 숫자 허용: contracts DeviceConfigVersion의 최대 길이(설정값 아님)

        /**
         * 응답 본문(`{ "data": { ... }, "meta": { ... } }`)을 읽습니다. 앱이 쓰는 칸이 하나라도 빠지거나 형식이 틀리면
         * [InvalidDeviceConfigException]입니다. 부르는 쪽은 그 응답 전체를 버리고 마지막 설정을 그대로 씁니다.
         * [receivedAtEpochMs]는 응답을 받은 때의 기기 시각입니다. 모르면(`null`) 서버 시각과의 차이를 알 수 없어 [timeContext]가 `null`입니다.
         */
        fun parse(text: String, receivedAtEpochMs: Long? = null): DeviceSettings {
            val root = try {
                JSONObject(text)
            } catch (e: JSONException) {
                throw InvalidDeviceConfigException("설정 응답을 읽지 못했습니다.", e)
            }
            val data = root.optJSONObject("data") ?: throw InvalidDeviceConfigException("설정 응답에 data가 없습니다.")
            val version = data.opt("configVersion")
            if (version !is String || version.isEmpty() || version.length > VERSION_MAX_LENGTH) {
                throw InvalidDeviceConfigException("설정 버전 형식이 다릅니다.")
            }
            if (!data.has("minSupportedAppVersion")) {
                throw InvalidDeviceConfigException("설정 응답에 minSupportedAppVersion이 없습니다.")
            }
            val minVersion = when (val value = data.get("minSupportedAppVersion")) {
                JSONObject.NULL -> null
                is String -> value
                else -> throw InvalidDeviceConfigException("최소 지원 버전 형식이 다릅니다.")
            }
            val detection = data.optJSONObject("detection") ?: throw InvalidDeviceConfigException("설정 응답에 detection이 없습니다.")
            return DeviceSettings(
                configVersion = version,
                device = DeviceConfig.fromDetection(detection),
                rules = DetectionRules.fromDetection(detection),
                lying = LyingRules.fromDetection(detection),
                isBedroom = isBedroomOf(data),
                floorLineY = floorLineYOf(data),
                minSupportedAppVersion = minVersion,
                shadowModelSha256 = shadowModelSha256Of(detection),
                shadowRecord = ShadowRecordRules.fromDetection(detection),
                timeContext = timeContextOf(root, data, receivedAtEpochMs),
                isDemoModeAllowed = data.optJSONObject("device")?.opt("isDemoModeAllowed") == true,
                isRecipientActive = isRecipientActiveOf(data),
                receivedAtEpochMs = receivedAtEpochMs,
                text = text,
            )
        }

        private fun timeContextOf(root: JSONObject, data: JSONObject, receivedAtEpochMs: Long?): TimeContext? {
            val recipient = data.optJSONObject("recipient")
            return TimeContext.of(
                recipientStart = recipient?.opt("sleepStart"),
                recipientEnd = recipient?.opt("sleepEnd"),
                serverTime = root.optJSONObject("meta")?.opt("serverTime"),
                receivedAtEpochMs = receivedAtEpochMs,
            )
        }

        /** contracts `RecipientStatus`의 운영 중 값 */
        private const val RECIPIENT_ACTIVE = "ACTIVE"

        private fun isRecipientActiveOf(data: JSONObject): Boolean {
            val status = data.optJSONObject("recipient")?.opt("status") as? String ?: return true
            return status == RECIPIENT_ACTIVE
        }

        /** contracts `CameraLocation`의 침실 값 */
        private const val BEDROOM = "BEDROOM"

        private fun isBedroomOf(data: JSONObject): Boolean? =
            (data.optJSONObject("device")?.opt("location") as? String)?.let { it == BEDROOM }

        private fun floorLineYOf(data: JSONObject): Double? {
            val value = data.optJSONObject("device")?.opt("floorLineY")
            return if (value is Number && value.toDouble() in 0.0..1.0) value.toDouble() else null
        }

        private fun shadowModelSha256Of(detection: JSONObject): String? {
            val value = detection.optJSONObject("shadow")?.opt("modelSha256")
            return if (value is String && ShadowModelStore.SHA256.matches(value)) value else null
        }
    }
}

/** 앱 버전 `주.부.수`(Android `versionName`) 비교(06장 1, 부록 B 257번). 앞자리부터 숫자로 견줍니다(`1.10.0` > `1.9.0`). */
object AppVersion {
    private val FORMAT = Regex("""^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$""")

    /** [app]이 [min]보다 낮으면 참. [min]이 `null`이거나 둘 중 하나가 형식이 아니면 검사하지 않고 거짓입니다. */
    fun isBelow(app: String, min: String?): Boolean {
        val a = parts(app) ?: return false
        val m = min?.let(::parts) ?: return false
        for (i in a.indices) {
            if (a[i] != m[i]) return a[i] < m[i]
        }
        return false
    }

    private fun parts(value: String): List<Long>? =
        FORMAT.matchEntire(value)?.groupValues?.drop(1)?.map { it.toLongOrNull() ?: return null }
}
