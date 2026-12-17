package cloud.carenoteai.detect.push

import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * 감지 폰의 FCM 받기(이슈 #122 할 일 7번). 서버는 WebSocket이 끊긴 기기에 `CHECK_STATE` 데이터 메시지를 보냅니다(#101, #105).
 * google-services.json이 없는 빌드에서는 Firebase가 켜지지 않아 이 서비스가 불리지 않습니다(사람이 할 일, PR 본문).
 * FCM 토큰을 서버에 알리는 일(`onNewToken` → heartbeat `fcmToken`, #118 할 일 2번)은 이 이슈 밖입니다(PR 본문 후속).
 * 메시지 내용과 토큰은 로그에 남기지 않습니다.
 */
class DetectorMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        if (!DeviceCommand.isCheckState(message.data)) return
        Log.i(TAG, "CHECK_STATE를 받음")
        DeviceCommand.handleCheckState(applicationContext)
    }

    companion object {
        private const val TAG = "DetectorMessaging"
    }
}
