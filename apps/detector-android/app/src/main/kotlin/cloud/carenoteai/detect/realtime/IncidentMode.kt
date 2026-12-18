package cloud.carenoteai.detect.realtime

import cloud.carenoteai.detect.api.PostureSummary
import cloud.carenoteai.detect.api.PostureSummaryReport
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.pose.Landmark

/**
 * 감지 폰의 사건 모드 상태(03 F-DET-07, 이슈 #122 할 일 1~3번). 시각은 기기의 epoch 밀리초이고 부르는 쪽이 넘깁니다(시험에서 시계를 당김).
 *
 * - 시작: 자기 기기는 이벤트 응답의 사건 ID([start]), 다른 기기는 `INCIDENT_MODE_START`나 상태 조회의 답([onState]).
 * - 멈춤: `INCIDENT_MODE_STOP`([stop]), 상태 조회가 유지하지 말라고 함([onState]), 서버에 [stopIfUnreachable]의 시간 동안 닿지 않음.
 * - 재확인: `RECHECK_REQUEST`를 받으면 그 요청 번호를 싣고 순번을 1부터 다시 셉니다. 순번은 이 폰 안에서만 늘어납니다(부록 B 270번).
 *   재확인 중이 아니면 요청 번호는 `null`, 순번은 0입니다(contracts `SkeletonFramePayload.seq`는 0 이상).
 * - 자세 요약(F-ESC-11, #177): 사건 모드의 상태 조회가 마지막 자세를 요약해 싣습니다([nextSummary]). 순번은 좌표와 같은 것을 이어 셉니다(부록 B 270번).
 * - 사건 모드를 멈추거나 다른 사건으로 바뀌면 요청 번호와 순번을 버립니다.
 *
 * 여러 스레드(WebSocket 수신, 상태 조회, 분석 스레드)가 부르므로 모든 함수는 잠금 안에서 돕니다. [Listener]도 잠금 안에서 불립니다.
 */
class IncidentMode(private val listener: Listener) {
    fun interface Listener {
        /** 사건 모드가 켜지거나(사건 ID) 꺼짐(`null`). 같은 사건으로 다시 시작하면 부르지 않습니다. */
        fun onChanged(incidentId: String?)
    }

    private var incidentId: String? = null
    private var recheckRequestId: String? = null
    private var seq = 0
    private var lastContactMs: Long? = null
    private var lastPosture: Posture? = null
    private var lastPostureMs: Long? = null

    /**
     * 마지막 상태 조회가 알려 준 "회복 확인 대기 중". [onState]가 매번 덮어쓰고,
     * 상태 조회가 [stopIfUnreachable]의 시간 넘게 성공하지 못하면 거짓으로 돌립니다(오래된 참 값이 굳지 않게).
     */
    @Volatile
    var isRecoveryPending: Boolean = false
        private set
    private var lastStateMs: Long? = null

    @get:Synchronized
    val currentIncidentId: String?
        get() = incidentId

    @get:Synchronized
    val isActive: Boolean
        get() = incidentId != null

    /** 사건 모드를 시작합니다. 이미 같은 사건이면 그대로 둡니다. 다른 사건이면 그 사건으로 바꿉니다. */
    @Synchronized
    fun start(incidentId: String, nowMs: Long) {
        lastContactMs = nowMs
        if (this.incidentId == incidentId) return
        this.incidentId = incidentId
        recheckRequestId = null
        seq = 0
        lastPosture = null
        lastPostureMs = null
        listener.onChanged(incidentId)
    }

    /** `INCIDENT_MODE_STOP`. 다른 사건의 멈춤 지시면 무시합니다. [incidentId]가 `null`이면 어떤 사건이든 멈춥니다. */
    @Synchronized
    fun stop(incidentId: String?) {
        val current = this.incidentId ?: return
        if (incidentId != null && incidentId != current) return
        this.incidentId = null
        recheckRequestId = null
        seq = 0
        lastContactMs = null
        lastPosture = null
        lastPostureMs = null
        listener.onChanged(null)
    }

    /** `RECHECK_REQUEST`. 사건 모드가 아니었거나 다른 사건이면 그 사건으로 시작합니다. 새 요청 번호면 순번을 처음부터 셉니다. */
    @Synchronized
    fun onRecheckRequest(incidentId: String, recheckRequestId: String, nowMs: Long) {
        start(incidentId, nowMs)
        adoptRecheck(recheckRequestId)
    }

    /** 서버에서 무엇이든 받았을 때(WebSocket 메시지, 상태 조회 응답) 부릅니다. 닿지 않은 시간을 다시 잽니다. */
    @Synchronized
    fun onServerContact(nowMs: Long) {
        if (incidentId != null) lastContactMs = nowMs
    }

    /** 상태 조회(`GET /devices/{deviceId}/state`)의 답. 유지하지 말라면 멈추고, 유지하라면 그 사건으로 시작합니다. */
    @Synchronized
    fun onState(state: DeviceState, nowMs: Long) {
        isRecoveryPending = state.isRecoveryPending
        lastStateMs = nowMs
        val stateIncidentId = state.incidentId
        if (!state.isIncidentMode) {
            stop(null)
            return
        }
        if (stateIncidentId != null) {
            start(stateIncidentId, nowMs)
            state.recheckRequestId?.let(::adoptRecheck)
        } else {
            // 유지하라는데 사건 ID가 없으면 지금 사건을 그대로 둡니다.
            onServerContact(nowMs)
        }
    }

    /** 사건 모드인데 서버에 [unreachableStopMs] 넘게 닿지 않았으면 멈추고 참을 돌려줍니다. */
    @Synchronized
    fun stopIfUnreachable(nowMs: Long, unreachableStopMs: Long): Boolean {
        val lastState = lastStateMs
        if (isRecoveryPending && lastState != null && nowMs - lastState >= unreachableStopMs) isRecoveryPending = false
        val last = lastContactMs ?: return false
        if (incidentId == null || nowMs - last < unreachableStopMs) return false
        stop(null)
        return true
    }

    /**
     * 사건 모드면 보낼 프레임을 만들고, 아니면 `null`. 재확인 중이면 순번을 하나 올립니다.
     * [landmarks]가 관절 33개가 아니면(사람 없음) 좌표 없이 보냅니다.
     */
    @Synchronized
    fun nextFrame(deviceId: String, posture: Posture, landmarks: List<Landmark>, landmarkCount: Int): OutgoingFrame? {
        val current = incidentId ?: return null
        val requestId = recheckRequestId
        val frameSeq = if (requestId != null) ++seq else 0
        return OutgoingFrame(
            incidentId = current,
            deviceId = deviceId,
            posture = posture,
            landmarks = landmarks.takeIf { it.size == landmarkCount },
            recheckRequestId = requestId,
            seq = frameSeq,
        )
    }

    /**
     * 분석된 자세를 기억합니다(자세 요약의 재료). 사건 모드가 아니면 아무것도 하지 않습니다.
     * 좌표를 보내는 [nextFrame]과 따로 부르는 까닭: WebSocket이 끊겨도 요약은 상태 조회(HTTP)로 가야 하기 때문입니다(F-ESC-11).
     */
    @Synchronized
    fun recordPosture(posture: Posture, nowMs: Long) {
        if (incidentId == null) return
        lastPosture = posture
        lastPostureMs = nowMs
    }

    /**
     * 사건 모드면 상태 조회에 실을 자세 요약을 만들고, 아니면 `null`(F-ESC-11 1번). 좌표는 싣지 않습니다.
     * 마지막 자세를 받은 지 [staleMs] 넘게 지났거나 한 번도 없으면 사람이 안 보이는 것으로 보냅니다(분석이 멈춘 폰이 낡은 누움을 보고하지 않게).
     * 재확인 중이면 요청 번호를 싣고 좌표와 같은 순번을 하나 올립니다.
     */
    @Synchronized
    fun nextSummary(nowMs: Long, staleMs: Long): PostureSummaryReport? {
        if (incidentId == null) return null
        val posture = lastPosture
        val at = lastPostureMs
        val summary = if (posture == null || at == null || nowMs - at > staleMs) PostureSummary.NOT_VISIBLE else summaryOf(posture)
        val requestId = recheckRequestId
        return PostureSummaryReport(summary, requestId, if (requestId != null) ++seq else 0)
    }

    private fun summaryOf(posture: Posture): PostureSummary = when (posture) {
        Posture.LYING -> PostureSummary.LYING
        Posture.SITTING, Posture.STANDING -> PostureSummary.SIT_OR_STAND
        Posture.UNKNOWN -> PostureSummary.NOT_VISIBLE
    }

    private fun adoptRecheck(requestId: String) {
        if (recheckRequestId == requestId) return
        recheckRequestId = requestId
        seq = 0
    }
}

/** 상태 조회 응답의 `data`(서버 `DeviceStateResponse`). 감지 앱이 쓰는 값만 담습니다. */
data class DeviceState(
    val isIncidentMode: Boolean,
    val incidentId: String?,
    val recheckRequestId: String?,
    /** 회복 확인 대기 중인 사건이 있는지(`recoveryPending`, G-48). 누움 판정이 `lying.after_recovery_still_min` 기준을 켜는 데 씁니다(03 F-DET-04). */
    val isRecoveryPending: Boolean = false,
    /** 영상 송출 지시(`stream`, #185). 보내지 않을 때와 이 칸이 없는 옛 서버 응답은 `null`. */
    val stream: StreamInstruction? = null,
)
