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

    /** 지금 판정에 쓰는 서버 설정 버전. 설정을 한 번도 받지 못해 감지를 시작하지 않았으면 `null` */
    @Volatile
    var appliedConfigVersion: String? = null
        private set

    /**
     * 앱 버전이 설정의 최소 지원 버전(`minSupportedAppVersion`)보다 낮은지(02 F-DEV-06 4번). 낮아도 감지는 멈추지 않습니다.
     * `DT-050` 화면(#118)이 "업데이트 필요"로 보입니다. 화면이 아직 없어 지금은 상태만 둡니다(이슈 #627 할 일 8번).
     */
    @Volatile
    var isAppUpdateNeeded: Boolean = false
        internal set

    /** 감지 화면이 설정 적용을 기다릴 때 둡니다. 화면 스레드에서 불립니다. */
    @Volatile
    var onConfigAppliedListener: (() -> Unit)? = null

    internal fun onConfigApplied(configVersion: String) {
        appliedConfigVersion = configVersion
        onConfigAppliedListener?.invoke()
    }

    internal fun onServiceStopped() {
        isServiceRunning = false
        appliedConfigVersion = null
    }

    /** `DT-040` 숨은 메뉴의 스켈레톤 보기로 넘기는 최신 값(이슈 #661). 화면이 붙어 있을 때만 값을 만듭니다. */
    val skeletonPreview = SkeletonPreview(FPS_WINDOW_MS)

    fun onPose(frame: PoseFrame) {
        val now = SystemClock.uptimeMillis()
        lastPoseAtUptimeMs = now
        if (frame.landmarks.isNotEmpty()) {
            lastPersonSeenAtUptimeMs = now
        }
    }

    private const val FPS_WINDOW_MS = 1_000L // 숫자 허용: 추론 fps는 1초 동안의 프레임 수
}
