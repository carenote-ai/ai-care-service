package cloud.carenoteai.detect.pose

import java.util.concurrent.TimeUnit

/**
 * 카메라 프레임을 설정의 추론 fps(`inference_fps`)로만 넘깁니다. 시각은 단조 증가하는 밀리초입니다.
 * 처음 프레임은 늘 넘기고, 그 뒤로는 앞서 넘긴 프레임에서 `1초 / fps`가 지난 프레임만 넘깁니다.
 * 발열 때는 감지 서비스가 [setFps]로 fps를 낮추고 되돌립니다(#118). 카메라를 다시 열지 않습니다.
 */
class FrameThrottle(fps: Int) {
    @Volatile
    private var intervalMs: Long = intervalOf(fps)

    /** 다음 프레임부터 [fps]로 넘깁니다. 다른 스레드에서 불러도 됩니다. */
    fun setFps(fps: Int) {
        intervalMs = intervalOf(fps)
    }

    private fun intervalOf(fps: Int): Long {
        require(fps > 0) { "fps는 양수여야 합니다." }
        return TimeUnit.SECONDS.toMillis(1) / fps
    }

    private var lastAcceptedMs: Long? = null

    @Synchronized
    fun shouldProcess(nowMs: Long): Boolean {
        val last = lastAcceptedMs
        if (last != null && nowMs - last < intervalMs) {
            return false
        }
        lastAcceptedMs = nowMs
        return true
    }
}
