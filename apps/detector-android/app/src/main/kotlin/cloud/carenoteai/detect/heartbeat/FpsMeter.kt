package cloud.carenoteai.detect.heartbeat

import java.util.concurrent.TimeUnit

/**
 * 실제 추론 fps(heartbeat `actualFps`). 자세 추정 결과가 나온 프레임 수를 지난번 [take]부터 지난 시간으로 나눕니다.
 * 카메라가 멈춰 결과가 없으면 0입니다. 시각은 단조 증가하는 밀리초입니다. 분석 스레드가 세고 heartbeat 스레드가 읽어 잠급니다.
 */
class FpsMeter(startMs: Long) {
    private var count = 0
    private var sinceMs = startMs

    @Synchronized
    fun onFrame() {
        count++
    }

    /** 지난번부터의 평균 fps를 돌려주고 다시 셉니다. */
    @Synchronized
    fun take(nowMs: Long): Double {
        val elapsedMs = nowMs - sinceMs
        val fps = if (elapsedMs > 0) count * TimeUnit.SECONDS.toMillis(1).toDouble() / elapsedMs else 0.0
        count = 0
        sinceMs = nowMs
        return fps
    }
}
