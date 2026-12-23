package cloud.carenoteai.detect.service

import android.os.SystemClock
import cloud.carenoteai.detect.heartbeat.HeartbeatState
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

    /** WebSocket 연결 여부(heartbeat `isWsConnected`). `AUTH`가 통과한 동안 참입니다(#122). */
    @Volatile
    var isWsConnected: Boolean = false
        internal set

    /** 사건 모드인 사건 ID(#122). 사건 모드가 아니면 `null`. `DT-040`이 "담당자가 확인하고 있습니다"를 보입니다. */
    @Volatile
    var incidentId: String? = null
        private set

    /** 영상을 보내는 중인지(`DT-040` 문구). LiveKit 방에 영상 트랙을 내보낸 동안 참입니다(#185). */
    @Volatile
    var isVideoStreaming: Boolean = false
        internal set

    /** 감지 화면이 사건 모드 표시를 바꿀 때 둡니다. 아무 스레드에서나 불리므로 화면이 화면 스레드로 넘깁니다. */
    @Volatile
    var onIncidentChangedListener: (() -> Unit)? = null

    internal fun onIncidentChanged(incidentId: String?) {
        this.incidentId = incidentId
        onIncidentChangedListener?.invoke()
    }

    /** 마지막으로 보내려 한 heartbeat(#118). 아직 없으면 `null`. `DT-050`이 보여 줍니다. */
    @Volatile
    var lastHeartbeat: HeartbeatReport? = null
        internal set

    /**
     * 서버 시각 − 기기 시각(밀리초). heartbeat 응답의 `meta.serverTime`으로 셉니다(02 F-DEV-04 "기기 시각", 이슈 #118 할 일 2번).
     * 판정 시각 보정(취침 시간대 판정 등)이 이 값을 씁니다. 아직 못 받았으면 `null`. 메모리에만 두고 다시 켜면 첫 heartbeat에서 다시 셉니다.
     */
    @Volatile
    var clockOffsetMs: Long? = null
        internal set

    /** 기기 시각을 서버 시각으로 보정합니다. 차이를 아직 모르면 기기 시각 그대로입니다. */
    fun serverEpochMs(deviceEpochMs: Long): Long = deviceEpochMs + (clockOffsetMs ?: 0L)

    /** 감지 화면이 설정 적용을 기다릴 때 둡니다. 화면 스레드에서 불립니다. */
    @Volatile
    var onConfigAppliedListener: (() -> Unit)? = null

    /**
     * 지금 판정에 쓰는 설정의 `fall.requireLying`(#730). `false`면 관리자 민감도 '시연(앉아도 감지)', `true`면 그 밖의 묶음(높음·보통·낮음)입니다.
     * 설정 응답에 묶음 이름이 없어 높음·보통·낮음은 나누지 않습니다. 설정을 받기 전이면 `null`
     */
    @Volatile
    var appliedRequireLying: Boolean? = null
        private set

    internal fun onConfigApplied(configVersion: String, requireLying: Boolean) {
        appliedRequireLying = requireLying
        appliedConfigVersion = configVersion
        onConfigAppliedListener?.invoke()
    }

    /**
     * 받은 설정의 대상자가 운영 중인지(`recipient.status`, #958). 거짓이면 `DT-040`이 "운영 준비 중"을 보입니다. 설정을 받기 전이면 `null`.
     * 감지 값이 아니라 설정 버전과 상관없이 바뀌므로, 설정을 받을 때마다 [onRecipientStatus]로 반영합니다.
     */
    @Volatile
    var isRecipientActive: Boolean? = null
        private set

    /** 화면 스레드에서 불립니다. 값이 바뀌면 감지 화면이 상태 문구를 다시 그립니다. */
    internal fun onRecipientStatus(isActive: Boolean) {
        if (isRecipientActive == isActive) return
        isRecipientActive = isActive
        onConfigAppliedListener?.invoke()
    }

    /** 마지막으로 낙상을 확정한 때(부팅 뒤 지난 밀리초). 없으면 `null`. `DT-040`이 잠시 "낙상 감지"를 보입니다. 메모리에만 둡니다. */
    @Volatile
    var lastFallAtUptimeMs: Long? = null
        private set

    /** 마지막으로 확정한 낙상의 점수. `DT-040` 스켈레톤 보기가 낙상 감지 표시 동안 보입니다. 메모리에만 둡니다. */
    @Volatile
    var lastFallScore: Double? = null
        private set

    /** 감지 화면이 낙상 감지 표시를 바꿀 때 둡니다. 분석 스레드에서 불리므로 화면이 화면 스레드로 넘깁니다. */
    @Volatile
    var onFallDetectedListener: (() -> Unit)? = null

    internal fun onFallDetected(uptimeMs: Long, score: Double?) {
        lastFallScore = score
        lastFallAtUptimeMs = uptimeMs
        onFallDetectedListener?.invoke()
    }

    internal fun onServiceStopped() {
        isServiceRunning = false
        lastFallAtUptimeMs = null
        lastFallScore = null
        appliedConfigVersion = null
        appliedRequireLying = null
        isRecipientActive = null
        lastHeartbeat = null
        isWsConnected = false
        onIncidentChanged(null)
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

/** heartbeat 한 번의 기록(`DT-050`, #118). [isSent]는 서버가 받았는지, [inferenceFps]는 그때의 발열 단계 추론 fps입니다. */
data class HeartbeatReport(
    val atEpochMs: Long,
    val state: HeartbeatState,
    val isSent: Boolean,
    val inferenceFps: Int,
)
