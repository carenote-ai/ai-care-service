package cloud.carenoteai.detect.heartbeat

import cloud.carenoteai.detect.outbox.RetryBackoff
import java.util.concurrent.TimeUnit

/**
 * 카메라를 열었는지 기록합니다(02 F-DEV-04, 이슈 #118 할 일 3번). 시각은 단조 증가하는 밀리초(`SystemClock.uptimeMillis`)입니다.
 * - 열기를 시도하면([onAttempt]) 그때부터 "열리지 않음"을 셉니다. 열리면([onOpened]) 지웁니다.
 * - 열지 못하면([onFailed]) 다시 시도할 때까지 기다릴 시간을 돌려줍니다. 실패가 이어질수록 늘립니다(1초 → 2초 → 4초 … 60초, [RetryBackoff]).
 * - 열리지 않은 채 `device.camera_fail_min`분을 넘으면 [isCameraOk]가 거짓입니다. heartbeat의 `isCameraOk`에 그대로 싣습니다.
 *   그 전의 잠깐 실패(다시 열기 중)는 정상으로 봅니다. 서버는 이 값이 거짓이면 끊김과 같게 알립니다(F-DEV-04).
 * - 아직 열기를 시도하지 않았으면(설정을 받기 전) 정상으로 봅니다.
 * 화면 스레드와 heartbeat 스레드가 함께 쓰므로 잠급니다.
 */
class CameraHealth {
    private var notOpenSinceMs: Long? = null
    private var failures = 0

    @Synchronized
    fun onAttempt(nowMs: Long) {
        if (notOpenSinceMs == null) notOpenSinceMs = nowMs
    }

    @Synchronized
    fun onOpened() {
        notOpenSinceMs = null
        failures = 0
    }

    /** 열지 못함. 다시 열기까지 기다릴 시간(밀리초)을 돌려줍니다. */
    @Synchronized
    fun onFailed(nowMs: Long): Long {
        if (notOpenSinceMs == null) notOpenSinceMs = nowMs
        failures++
        return RetryBackoff.delayMs(failures)
    }

    @Synchronized
    fun isCameraOk(nowMs: Long, cameraFailMin: Int): Boolean {
        val since = notOpenSinceMs ?: return true
        return nowMs - since <= TimeUnit.MINUTES.toMillis(cameraFailMin.toLong())
    }
}
