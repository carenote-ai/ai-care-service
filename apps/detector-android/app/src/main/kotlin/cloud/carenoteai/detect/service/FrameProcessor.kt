package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.pose.PoseFrame

/**
 * 분석 스레드에서 프레임 하나를 처리합니다: 판정 → 낙상이면 [onFall] → 스켈레톤 보기에 최신 값 하나(이슈 #661).
 * 스켈레톤 보기는 판정과 전송이 끝난 뒤에만 받고 판정에 아무것도 돌려주지 않으므로, 켜도 꺼도 판정 결과와 전송 시각은 같습니다(FrameProcessorTest).
 */
class FrameProcessor(
    private val active: () -> ActiveDetection?,
    private val preview: SkeletonPreview,
    private val onFall: (PendingEvent) -> Unit,
) {
    fun onFrame(frame: PoseFrame, nowEpochMs: Long, uptimeMs: Long) {
        val current = active() ?: return
        val judged = current.onFrame(frame, nowEpochMs, uptimeMs)
        judged.fallEvent?.let(onFall)
        preview.offer(frame, judged.frame?.posture, uptimeMs)
    }
}
