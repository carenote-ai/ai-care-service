package cloud.carenoteai.detect.heartbeat

import java.util.concurrent.TimeUnit

/**
 * 화면이 너무 어두운지(`isTooDark`, 02 F-DEV-04, 부록 B 182번). 사람이 없는 것과는 따로 봅니다(밝기만 봄).
 * 프레임 평균 밝기(0~255)가 `device.dark_luma_threshold` 미만인 상태가 `device.dark_confirm_sec` 이어지면 참입니다.
 * 한 프레임이라도 기준 이상이면 다시 셉니다. 시각은 단조 증가하는 밀리초입니다. 분석 스레드가 쓰고 heartbeat 스레드가 읽어 잠급니다.
 */
class DarknessMeter {
    private var darkSinceMs: Long? = null

    @Synchronized
    fun onLuma(luma: Double, nowMs: Long, thresholdLuma: Int) {
        darkSinceMs = if (luma < thresholdLuma) darkSinceMs ?: nowMs else null
    }

    @Synchronized
    fun isTooDark(nowMs: Long, confirmSec: Int): Boolean {
        val since = darkSinceMs ?: return false
        return nowMs - since >= TimeUnit.SECONDS.toMillis(confirmSec.toLong())
    }
}
