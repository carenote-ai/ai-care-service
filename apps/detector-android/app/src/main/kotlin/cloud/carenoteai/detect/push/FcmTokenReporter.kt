package cloud.carenoteai.detect.push

import android.content.Context
import android.util.Log
import androidx.core.content.edit
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging

/** [FcmTokenReporter]가 값을 두는 곳. 앱에서는 SharedPreferences, 시험에서는 메모리입니다. */
interface FcmTokenStorage {
    fun get(key: String): String?
    fun put(key: String, value: String?)
}

/**
 * 감지 폰의 FCM 토큰을 서버에 알리는 일(이슈 #1004, 02 F-DEV-02 등록·F-DEV-04 heartbeat `fcmToken`, 부록 B 134번).
 * - 지금 토큰(`current`)과 서버가 받은 토큰(`reported`)을 둡니다. 둘이 다를 때만 다음 heartbeat에 싣습니다.
 * - 등록 요청에 실어 등록이 성공하면 그 토큰은 서버가 받은 것으로 봅니다.
 * - `onNewToken`이 오면 `current`만 바꿉니다. heartbeat가 받아들여지면(`Sent`) 그 토큰을 `reported`로 둡니다.
 * 토큰 값은 로그에 남기지 않습니다.
 */
class FcmTokenReporter(private val storage: FcmTokenStorage) {
    /** 새로 받은 토큰(`onNewToken`, 시작 때 받아 온 토큰). 빈 값은 버립니다. */
    @Synchronized
    fun onToken(token: String?) {
        if (token.isNullOrBlank()) return
        storage.put(KEY_CURRENT, token)
    }

    /** 지금 아는 토큰. 아직 못 받았으면 `null`(등록 요청에 실음) */
    @Synchronized
    fun currentToken(): String? = storage.get(KEY_CURRENT)

    /** 다음 heartbeat에 실을 토큰. 서버가 이미 받은 토큰이거나 토큰이 없으면 `null` */
    @Synchronized
    fun tokenToReport(): String? {
        val current = storage.get(KEY_CURRENT) ?: return null
        return if (current == storage.get(KEY_REPORTED)) null else current
    }

    /** 등록 요청이나 heartbeat로 서버가 [token]을 받았습니다. */
    @Synchronized
    fun markReported(token: String) {
        storage.put(KEY_REPORTED, token)
    }

    /** 기기 등록을 새로 할 때(다른 대상자로 다시 등록 포함). 서버가 받은 토큰 기록만 지우고 지금 토큰은 둡니다. */
    @Synchronized
    fun forgetReported() {
        storage.put(KEY_REPORTED, null)
    }

    companion object {
        private const val TAG = "FcmTokenReporter"
        private const val PREFS_NAME = "detector_fcm_token"
        private const val KEY_CURRENT = "current"
        private const val KEY_REPORTED = "reported"

        fun of(context: Context): FcmTokenReporter {
            val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return FcmTokenReporter(object : FcmTokenStorage {
                override fun get(key: String): String? = prefs.getString(key, null)
                override fun put(key: String, value: String?) = prefs.edit(commit = true) { if (value == null) remove(key) else putString(key, value) }
            })
        }

        /**
         * 토큰을 받아 [reporter]에 넣습니다(기다리지 않음). 등록 화면이 열릴 때와 감지 서비스가 켜질 때 부릅니다.
         * 등록 때 아직 못 받았거나 `onNewToken`을 놓쳤어도 다음 heartbeat로 알리게 합니다.
         * `google-services.json` 없이 빌드해 Firebase가 꺼져 있으면 아무것도 하지 않습니다. 앱은 토큰 없이 동작합니다(이슈 #1004 지킬 것).
         */
        fun refresh(context: Context, reporter: FcmTokenReporter) {
            if (FirebaseApp.getApps(context.applicationContext).isEmpty()) return
            try {
                FirebaseMessaging.getInstance().token
                    .addOnSuccessListener { token -> reporter.onToken(token) }
                    .addOnFailureListener { e -> Log.w(TAG, "FCM 토큰을 받지 못함: ${e.javaClass.simpleName}") }
            } catch (e: IllegalStateException) {
                Log.w(TAG, "FCM 토큰을 받지 못함: ${e.javaClass.simpleName}")
            }
        }
    }
}
