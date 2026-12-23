package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.activity.ActivityRecorder
import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.heartbeat.MotionMarker
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.pose.PoseFrame

/**
 * 분석 스레드에서 프레임 하나를 처리합니다: 판정 → 낙상이면 [onFall] → 스켈레톤 보기에 최신 값 하나(이슈 #661).
 * 스켈레톤 보기는 판정과 전송이 끝난 뒤에만 받고 판정에 아무것도 돌려주지 않으므로, 켜도 꺼도 판정 결과와 전송 시각은 같습니다(FrameProcessorTest).
 * [motion]이 있으면 판정한 프레임의 위치로 마지막 움직임 시각을 남깁니다(heartbeat `lastMotionAt`, #118). 판정 결과는 바꾸지 않습니다.
 * [activity]가 있으면 판정한 프레임을 활동 요약에 더합니다(#113). 판정 결과는 바꾸지 않습니다.
 * 장시간 누움 기준을 채우면 [onLying]을 부릅니다(03 F-DET-04, 이슈 #175). 낙상 판정 결과는 바꾸지 않습니다.
 * 미뤄 둔 설정이 이 프레임에서 적용되면 [onSettingsApplied]를 부릅니다(#632).
 * [onJudged]가 있으면 판정이 끝난 프레임과 자세를 넘깁니다(사건 모드 좌표 전송, #122). 판정 뒤에 부르므로 자세 분석이 먼저입니다(할 일 6번).
 */
class FrameProcessor(
    private val active: () -> ActiveDetection?,
    private val preview: SkeletonPreview,
    private val motion: MotionMarker? = null,
    private val onJudged: ((PoseFrame, Posture?) -> Unit)? = null,
    private val activity: ActivityRecorder? = null,
    private val onSettingsApplied: (() -> Unit)? = null,
    private val onLying: (PendingEvent) -> Unit = {},
    private val onFall: (PendingEvent) -> Unit,
) {
    fun onFrame(frame: PoseFrame, nowEpochMs: Long, uptimeMs: Long) {
        val current = active() ?: return
        val judged = current.onFrame(frame, nowEpochMs, uptimeMs)
        judged.fallEvent?.let(onFall)
        judged.lyingEvent?.let(onLying)
        if (judged.isSettingsApplied) onSettingsApplied?.invoke()
        val judgedFrame = judged.frame
        val position = judgedFrame?.position
        val length = judgedFrame?.bodyLength
        var isMoved = false
        if (motion != null && position != null && length != null) {
            // 프레임 시계(uptime 기준)를 기기 시각으로 바꿉니다. 낙상 이벤트와 같은 변환입니다(ActiveDetection).
            isMoved = motion.onBody(position, length, nowEpochMs - uptimeMs + judgedFrame.atMs, current.settings.rules.stillMoveRatio)
        }
        if (judgedFrame != null) {
            activity?.onFrame(nowEpochMs - uptimeMs + judgedFrame.atMs, judgedFrame.posture, position != null, isMoved, current.cancelledCandidateCount)
        }
        onJudged?.invoke(frame, judgedFrame?.posture)
        preview.offer(frame, judgedFrame?.posture, uptimeMs, judgedFrame?.score)
    }
}
