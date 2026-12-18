package cloud.carenoteai.detect.realtime

import cloud.carenoteai.detect.api.DeviceStateTransport
import cloud.carenoteai.detect.api.PostureSummaryReport
import cloud.carenoteai.detect.api.StateFetchResult
import cloud.carenoteai.detect.outbox.EventScheduler
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.util.concurrent.TimeUnit

/** 상태 조회 주기와 사건 모드를 멈추는 시간. 서버 설정(`device.statePollSec`·`statePollIncidentSec`·`incidentUnreachableStopMin`)에서 옵니다. */
data class StatePollTiming(
    val pollSec: Int,
    val pollIncidentSec: Int,
    val unreachableStopMin: Int,
)

/**
 * `GET /devices/{deviceId}/state`를 평소 [StatePollTiming.pollSec]초, 사건 모드 [StatePollTiming.pollIncidentSec]초마다 부릅니다(이슈 #122 할 일 3번).
 * - 답이 유지하지 말라면 사건 모드를 멈추고, 유지하라면 그 사건으로 시작합니다([IncidentMode.onState]).
 * - 사건 모드인데 서버에 [StatePollTiming.unreachableStopMin]분 동안 닿지 않으면 멈춥니다. 조회할 때마다 확인합니다.
 * - 사건 모드에서는 자세 요약을 함께 싣습니다(F-ESC-11, #177). 요약 없이 부르는 쪽(평소)은 그대로입니다. 409로 거부되면 새 요청 번호를 받아 와 한 번 더 보냅니다([fetchState]).
 * - FCM `CHECK_STATE`(할 일 7번)나 WebSocket 재연결 뒤에는 [pollNow]로 바로 부릅니다. 사건 모드가 아니어도 부릅니다.
 * - 401 `DEVICE_TOKEN_REVOKED`면 멈추고 [onTokenRevoked]를 부릅니다. 감지를 멈추는 일은 부른 쪽이 합니다.
 * 모든 일은 [scheduler]의 한 스레드에서 돕니다. 시각은 [clock](epoch 밀리초)으로 읽습니다.
 */
class StatePoller(
    private val transport: DeviceStateTransport,
    private val credentials: () -> DeviceCredentials?,
    private val timing: () -> StatePollTiming?,
    private val incidentMode: IncidentMode,
    private val clock: () -> Long,
    private val scheduler: EventScheduler,
    /** 상태 조회의 영상 송출 지시(`stream`)를 넘길 곳(#185). */
    private val stream: LiveStream? = null,
    private val onTokenRevoked: () -> Unit,
) {
    private var isStopped = false

    /** 다음 조회 예약을 구분합니다. [pollNow]가 끼어들면 앞 예약은 할 일 없이 끝납니다. */
    private var generation = 0

    fun start() = scheduler.execute { pollAndReschedule() }

    /** 지금 바로 조회하고 주기를 다시 잽니다. */
    fun pollNow() = scheduler.execute { pollAndReschedule() }

    fun shutdown() {
        scheduler.execute { isStopped = true }
        scheduler.shutdown()
    }

    private fun pollAndReschedule() {
        if (isStopped) return
        generation++
        val current = timing()
        if (current != null) {
            pollOnce(current)
        }
        if (isStopped) return
        val delaySec = when {
            current == null -> null
            incidentMode.isActive -> current.pollIncidentSec
            else -> current.pollSec
        }
        // 설정을 아직 받지 못했으면 주기를 모릅니다. 설정이 들어온 뒤 [pollNow]로 다시 시작합니다.
        if (delaySec == null) return
        val scheduled = generation
        scheduler.schedule(TimeUnit.SECONDS.toMillis(delaySec.toLong())) {
            if (scheduled == generation) pollAndReschedule()
        }
    }

    /** 마지막 자세를 받은 지 사건 모드 조회 주기(`device.statePollIncidentSec`)가 지나면 사람 안 보임으로 보냅니다. 분석이 이어지면 늘 그보다 새롭습니다. */
    private fun summaryNow(): PostureSummaryReport? = incidentMode.nextSummary(clock(), TimeUnit.SECONDS.toMillis((timing()?.pollIncidentSec ?: 0).toLong()))

    /**
     * 상태를 한 번 조회합니다. 요약을 싣고, 아래 두 경우에는 새 요청 번호로 한 번만 더 보냅니다.
     * - 409 거부(요청 번호나 순번이 맞지 않음): 서버가 새 요청을 냈을 수 있어 요약 없이 번호를 받아 온 뒤 보냅니다.
     * - 요약을 실었는데 응답이 다른 재확인 요청 번호를 알려 줌(번호를 받기 전에 보냈음): 그 번호로 보냅니다.
     * 다음 주기(30초)를 기다리면 재확인(30초)이 끝나 버리기 때문입니다.
     */
    private fun fetchState(creds: DeviceCredentials): StateFetchResult {
        var sent = summaryNow()
        var result = transport.fetch(creds, sent)
        if (result is StateFetchResult.Rejected) {
            val refreshed = transport.fetch(creds)
            if (refreshed is StateFetchResult.Received) onState(refreshed.state)
            sent = summaryNow()
            result = transport.fetch(creds, sent)
        } else if (result is StateFetchResult.Received && sent != null && result.state.recheckRequestId != null && result.state.recheckRequestId != sent.recheckRequestId) {
            onState(result.state)
            result = transport.fetch(creds, summaryNow())
        }
        return result
    }

    private fun onState(state: DeviceState) {
        incidentMode.onState(state, clock())
        stream?.onState(state)
    }

    private fun pollOnce(current: StatePollTiming) {
        val creds = credentials()
        if (creds != null) {
            when (val result = fetchState(creds)) {
                is StateFetchResult.Received -> onState(result.state)
                // 거부도 서버에 닿은 것입니다. 사건 모드를 계속 유지할지는 다음 조회의 답이 정합니다.
                StateFetchResult.Rejected -> incidentMode.onServerContact(clock())
                StateFetchResult.TokenRevoked -> {
                    isStopped = true
                    onTokenRevoked()
                    return
                }
                // 5xx·읽지 못한 답도 "닿지 않음"으로 셉니다. 지시를 받을 수 없는 상태가 이어지면 좌표를 계속 보내지 않게 하려는 것입니다.
                is StateFetchResult.Failed -> Unit
            }
        }
        incidentMode.stopIfUnreachable(clock(), TimeUnit.MINUTES.toMillis(current.unreachableStopMin.toLong()))
    }
}
