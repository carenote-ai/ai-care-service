package cloud.carenoteai.detect.config

import android.content.Context

/**
 * 지금 쓸 감지 설정을 돌려줍니다.
 * - 서버 설정 받기(시작할 때와 `config_poll_min`마다 `GET /devices/{deviceId}/config`)는 #95의 API와 계약이 들어오면 붙입니다.
 *   그때 이슈 #96 할 일 8번대로 "한 번도 받지 못하면 감지를 시작하지 않음"으로 바꿉니다.
 * - 그 전까지는 빌드 때 넣은 기본 설정 자원(config/detection.yaml의 `common` 중 앱이 읽는 키)을 씁니다(지휘 결정 12/12).
 */
class DeviceConfigRepository(private val context: Context) {
    @Volatile
    private var serverConfig: DeviceConfig? = null

    fun current(): DeviceConfig = serverConfig ?: buildDefault()

    /** 자세 분류·낙상 판정 설정값. #95 전까지 빌드 때 넣은 값을 씁니다(사용자 결정 12/13). */
    fun rules(): DetectionRules = DetectionRules.fromBuildDefault(readBuildDefault())

    /** 판정 설정까지 읽히는지 확인한 뒤 감지 설정을 돌려줍니다. 화면이 "감지 중"을 보이는데 서비스는 시작하지 못하는 일이 없게 합니다. */
    fun checked(): DeviceConfig {
        rules()
        return current()
    }

    private fun buildDefault(): DeviceConfig = DeviceConfig.fromBuildDefault(readBuildDefault())

    private fun readBuildDefault(): String =
        context.assets.open(DEFAULT_CONFIG_ASSET).bufferedReader(Charsets.UTF_8).use { it.readText() }

    companion object {
        const val DEFAULT_CONFIG_ASSET = "default-config.json"
    }
}
