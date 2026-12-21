package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.api.ShadowModelResult
import cloud.carenoteai.detect.config.DeviceSettings
import cloud.carenoteai.detect.judge.FallJudge
import cloud.carenoteai.detect.judge.JudgedFrame
import cloud.carenoteai.detect.judge.LyingContext
import cloud.carenoteai.detect.judge.LyingJudge
import cloud.carenoteai.detect.pose.PoseFrame
import cloud.carenoteai.detect.shadow.ShadowScores

/**
 * 받은 설정으로 도는 판정(이슈 #627 할 일 4번). 판정 값과 이벤트에 싣는 `configVersion`이 같은 [settings]에서 오므로 늘 짝이 맞습니다.
 * 감지 중에 새 설정을 받으면 [offer]합니다. 낙상 후보가 있으면 확정·취소될 때까지 옛 설정으로 판정하고, 끝난 다음 프레임부터 새 설정을 씁니다(이슈 #632).
 * 직전 좌표, 자세 다수결, 취소 수는 설정이 바뀌어도 이어집니다. 이미 보관함에 들어간 이벤트의 본문(버전 포함)은 바뀌지 않습니다.
 *
 * 낙상 이벤트에는 섀도 모델 결과(`shadowModel`)를 기록용으로 싣습니다(03 F-DET-02, 이슈 #651·#596). [shadow]가 이벤트 `clip` 구간의 창 점수 중
 * 가장 큰 값을 줍니다. 규칙 낙상 후보가 있는 프레임은 [ShadowScores.onRuleCandidate]로 알립니다(기록 전용 메시지의 "후보 없음" 조건).
 * 섀도 값은 판정 뒤에 읽기만 하므로 판정 결과(`score`, 후보 여부, 확정 시각)에 들어가지 않습니다.
 */
class ActiveDetection(
    initial: DeviceSettings,
    /** 회복 확인 대기 중인지(상태 조회의 `recoveryPending`). 누움 판정이 프레임마다 읽습니다. */
    private val isRecoveryPending: () -> Boolean = { false },
    private val shadow: ShadowScores = NO_SHADOW,
) {
    private val judge = FallJudge(initial.rules)
    private val lyingJudge = LyingJudge(initial.lying, initial.rules.stillMoveRatio, initial.rules.clipBeforeSec + initial.rules.clipAfterSec)
    private var pending: DeviceSettings? = null

    /** 지금 판정에 쓰는 설정 */
    @Volatile
    var settings: DeviceSettings = initial
        private set

    /**
     * 새 설정을 받습니다. 바로 바꿨으면 true입니다. 버전이 같거나 낙상 후보가 있어 미뤘으면 false입니다.
     * 미룬 설정은 하나만 두고, 더 새 것이 오면 바꿉니다. 지금 버전이 다시 오면 미룬 것을 버립니다.
     */
    @Synchronized
    fun offer(next: DeviceSettings): Boolean {
        pending = next.takeIf { it.configVersion != settings.configVersion }
        return applyPending()
    }

    private fun applyPending(): Boolean {
        val next = pending ?: return false
        if (!judge.tryUpdateRules(next.rules)) {
            return false
        }
        settings = next
        lyingJudge.update(next.lying, next.rules.stillMoveRatio, next.rules.clipBeforeSec + next.rules.clipAfterSec)
        pending = null
        return true
    }

    /**
     * 설정 버전이 같아도 바뀔 수 있는 기기 값(바닥 기준선, 카메라 위치)을 반영합니다. 받은 설정마다 부릅니다.
     * 이 값들은 설정 버전에 들어가지 않아, 버전이 같다고 건너뛰면 `DT-030`에서 저장한 기준선이 판정에 닿지 않습니다.
     */
    fun updateDevice(latest: DeviceSettings) {
        device = DeviceFacts(latest.isBedroom, latest.floorLineY)
    }

    /** 사건이 끝났을 때 부릅니다. 누움 구간을 새로 셉니다(03 F-DET-04 4번). */
    fun restartLying() = lyingJudge.restart()

    private data class DeviceFacts(val isBedroom: Boolean?, val floorLineY: Double?)

    @Volatile
    private var device = DeviceFacts(initial.isBedroom, initial.floorLineY)

    /** 일어나서 취소한 낙상 후보 수(활동 요약 #113). */
    val cancelledCandidateCount: Int get() = judge.cancelledCandidateCount

    /**
     * 프레임 하나를 판정합니다. 미뤄 둔 설정이 있고 후보가 끝났으면 이 프레임부터 새 설정을 씁니다. 낙상이 확정되면 보낼 이벤트를 돌려줍니다. 시각 변환은 [DetectionService]와 같습니다.
     * 취침 시간대는 같은 [settings]의 취침 시간대와 서버 시각 차이로 정합니다(이슈 #629). 모르면 시간대 가점 없이 판정합니다.
     */
    @Synchronized
    fun onFrame(frame: PoseFrame, nowEpochMs: Long, uptimeMs: Long): Judged {
        val isSettingsApplied = applyPending()
        val epochOffsetMs = nowEpochMs - uptimeMs
        val judged = judge.onFrame(frame) { frameMs -> settings.timeContext?.isSleepHoursAt(frameMs + epochOffsetMs) }
        if (judged != null) judge.candidateStartedMs?.let { shadow.onRuleCandidate(judged.atMs) }
        val event = judged?.fall?.let {
            val shadowModel = if (it.clip.isEmpty()) shadow.resultFor(it.candidateAtMs, it.confirmedAtMs) else shadow.resultFor(it.clip.first().atMs, it.clip.last().atMs)
            PendingEvent.fallDetected(it, settings.configVersion, epochOffsetMs, nowEpochMs, shadowModel = shadowModel)
        }
        val lyingEvent = judged?.let { lyingEventOf(frame, it, epochOffsetMs, nowEpochMs) }
        return Judged(judged, event, isSettingsApplied, lyingEvent)
    }

    /** 장시간 누움(03 F-DET-04). 취침 시간대는 낙상과 같이 서버 시각 차이로 보정한 시각으로 봅니다. */
    private fun lyingEventOf(frame: PoseFrame, judged: JudgedFrame, epochOffsetMs: Long, nowEpochMs: Long): PendingEvent? {
        val facts = device
        val context = LyingContext(
            isBedroom = facts.isBedroom,
            floorLineY = facts.floorLineY,
            isSleepHours = settings.timeContext?.isSleepHoursAt(judged.atMs + epochOffsetMs),
            isRecoveryPending = isRecoveryPending(),
        )
        val lying = lyingJudge.onFrame(frame, judged, context) ?: return null
        return PendingEvent.lyingDetected(lying, settings.configVersion, epochOffsetMs, nowEpochMs)
    }

    private companion object {
        /** 섀도 모델이 없는 판정(시험·옛 흐름). 이벤트에는 `version`·`score` 모두 `null`이 실립니다. */
        val NO_SHADOW = ShadowScores { _, _ -> ShadowModelResult(null, null) }
    }

    /** [isSettingsApplied]는 미뤄 둔 설정을 이 프레임에서 적용했는지입니다. [lyingEvent]는 이 프레임에서 장시간 누움 기준을 채웠을 때만 있습니다. */
    data class Judged(val frame: JudgedFrame?, val fallEvent: PendingEvent?, val isSettingsApplied: Boolean, val lyingEvent: PendingEvent? = null)
}
