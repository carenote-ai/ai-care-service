package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.api.ShadowModelResult
import cloud.carenoteai.detect.config.DeviceSettings
import cloud.carenoteai.detect.judge.FallJudge
import cloud.carenoteai.detect.judge.JudgedFrame
import cloud.carenoteai.detect.pose.PoseFrame

/**
 * 받은 설정 하나로 도는 판정(이슈 #627 할 일 4번). 판정 값과 이벤트에 싣는 `configVersion`이 같은 [settings]에서 오므로 늘 짝이 맞습니다.
 * 새 설정을 받으면 감지 서비스가 이 객체를 새로 만들어 바꿔 끼웁니다. 그 다음 프레임부터 새 값으로 판정합니다.
 * 이미 보관함에 들어간 이벤트의 본문(버전 포함)은 바뀌지 않습니다.
 *
 * 낙상 이벤트에는 섀도 모델 결과(`shadowModel`)를 기록용으로 싣습니다(03 F-DET-02, 이슈 #651). [shadowModelVersion]은 지금 가진 모델의 버전
 * (SHA-256 앞 12자, 없으면 `null`)을 돌려줍니다. 섀도 추론(#596)이 아직 없어 점수는 늘 `null`입니다. 이 값은 판정에 들어가지 않습니다.
 */
class ActiveDetection(val settings: DeviceSettings, private val shadowModelVersion: () -> String? = { null }) {
    private val judge = FallJudge(settings.rules)

    /** 이 설정으로 판정한 뒤 일어나서 취소한 낙상 후보 수(활동 요약 #113). */
    val cancelledCandidateCount: Int get() = judge.cancelledCandidateCount

    /**
     * 프레임 하나를 판정합니다. 낙상이 확정되면 보낼 이벤트를 돌려줍니다. 시각 변환은 [DetectionService]와 같습니다.
     * 취침 시간대는 같은 [settings]의 취침 시간대와 서버 시각 차이로 정합니다(이슈 #629). 모르면 시간대 가점 없이 판정합니다.
     */
    fun onFrame(frame: PoseFrame, nowEpochMs: Long, uptimeMs: Long): Judged {
        val epochOffsetMs = nowEpochMs - uptimeMs
        val judged = judge.onFrame(frame) { frameMs -> settings.timeContext?.isSleepHoursAt(frameMs + epochOffsetMs) }
        val event = judged?.fall?.let {
            PendingEvent.fallDetected(it, settings.configVersion, epochOffsetMs, nowEpochMs, shadowModel = ShadowModelResult(shadowModelVersion(), null))
        }
        return Judged(judged, event)
    }

    data class Judged(val frame: JudgedFrame?, val fallEvent: PendingEvent?)
}
