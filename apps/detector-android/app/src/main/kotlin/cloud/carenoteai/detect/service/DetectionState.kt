package cloud.carenoteai.detect.service

import android.content.Context
import androidx.core.content.edit

/**
 * 감지를 켰는지("설치 완료"를 눌렀는지)만 기기에 남깁니다. 재부팅·앱 재시작 뒤 감지를 다시 켤지 정할 때 씁니다.
 * 대상자 이름·주소는 여기에 두지 않습니다(이슈 #96 하지 말 것, 부록 B 79번).
 */
class DetectionState(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    var isDetectionStarted: Boolean
        get() = prefs.getBoolean(KEY_IS_DETECTION_STARTED, false)
        set(value) {
            prefs.edit { putBoolean(KEY_IS_DETECTION_STARTED, value) }
        }

    private companion object {
        const val PREFS_NAME = "detection_state"
        const val KEY_IS_DETECTION_STARTED = "is_detection_started"
    }
}
