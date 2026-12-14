package cloud.carenoteai.detect.service

import android.os.SystemClock
import cloud.carenoteai.detect.pose.PoseFrame

/**
 * 감지 서비스의 지금 상태(메모리에만 둠). 숨은 메뉴가 보여 주고, 좌표 전송(#99·#111)과 heartbeat(#118)가 이어서 씁니다.
 */
object DetectionStatus {
    @Volatile
    var isServiceRunning: Boolean = false
        internal set

    @Volatile
    var lastPoseAtUptimeMs: Long? = null
        private set

    @Volatile
    var lastPersonSeenAtUptimeMs: Long? = null
        private set

    fun onPose(frame: PoseFrame) {
        val now = SystemClock.uptimeMillis()
        lastPoseAtUptimeMs = now
        if (frame.landmarks.isNotEmpty()) {
            lastPersonSeenAtUptimeMs = now
        }
    }
}
