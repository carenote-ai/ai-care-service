package cloud.carenoteai.detect.push

import android.content.Context
import android.util.Log
import cloud.carenoteai.detect.service.DetectionService

/**
 * 감지 폰이 받는 FCM 데이터 메시지의 지시(contracts `FcmDeviceCommandData`, 명세 06장 6).
 * 지금은 `CHECK_STATE` 하나입니다. 내용은 싣지 않고, 받으면 WebSocket을 다시 잇고 `GET /devices/{deviceId}/state`로 지시를 받아 옵니다.
 */
object DeviceCommand {
    private const val TAG = "DeviceCommand"
    private const val KEY_COMMAND = "command"
    private const val CHECK_STATE = "CHECK_STATE"

    /** 감지 서비스가 켜져 있으면 서비스가 넣어 둡니다(WebSocket 다시 잇기 + 상태 조회). 꺼지면 `null` */
    @Volatile
    var checkStateHandler: (() -> Unit)? = null

    fun isCheckState(data: Map<String, String>): Boolean = data[KEY_COMMAND] == CHECK_STATE

    /**
     * `CHECK_STATE`를 처리합니다. 사건 모드가 아니어도 처리합니다(이슈 #122 할 일 7번).
     * 감지 서비스가 꺼져 있으면 켜 봅니다. 켜지면 서비스가 처음에 WebSocket을 열고 상태를 조회합니다.
     * 백그라운드라 시스템이 막으면(카메라 포그라운드 서비스 제한) 로그만 남깁니다. 감지를 켰던 기기는 서비스가 "다시 시작" 알림을 띄웁니다.
     */
    fun handleCheckState(context: Context) {
        val handler = checkStateHandler
        if (handler != null) {
            handler()
            return
        }
        try {
            DetectionService.start(context)
        } catch (e: IllegalStateException) {
            Log.w(TAG, "CHECK_STATE를 받았으나 감지 서비스를 켜지 못함: ${e.javaClass.simpleName}")
        } catch (e: SecurityException) {
            Log.w(TAG, "CHECK_STATE를 받았으나 감지 서비스를 켜지 못함: ${e.javaClass.simpleName}")
        }
    }
}
