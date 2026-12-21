package cloud.carenoteai.detect.push

import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * 감지 폰의 FCM 받기(이슈 #122 할 일 7번). 서버는 WebSocket이 끊긴 기기에 `CHECK_STATE` 데이터 메시지를 보냅니다(#101, #105).
 * google-services.json이 없는 빌드에서는 Firebase가 켜지지 않아 이 서비스가 불리지 않습니다(사람이 할 일, PR 본문).
 * 토큰이 바뀌면(`onNewToken`) [FcmTokenReporter]에 두고, 감지 서비스가 다음 heartbeat의 `fcmToken`으로 서버에 알립니다(#1004).
 * 메시지 내용과 토큰은 로그에 남기지 않습니다.
 */
class DetectorMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        if (!DeviceCommand.isCheckState(message.data)) return
        Log.i(TAG, "CHECK_STATE를 받음")
        DeviceCommand.handleCheckState(applicationContext)
    }

    override fun onNewToken(token: String) {
        FcmTokenReporter.of(applicationContext).onToken(token)
        Log.i(TAG, "FCM 토큰이 바뀜, 다음 heartbeat로 알림")
    }

    companion object {
        private const val TAG = "DetectorMessaging"
    }
}
