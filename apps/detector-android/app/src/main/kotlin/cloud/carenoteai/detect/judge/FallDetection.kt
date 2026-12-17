package cloud.carenoteai.detect.judge

import java.time.Instant
import org.json.JSONObject

/**
 * 확정한 낙상 하나. 시각은 모두 [cloud.carenoteai.detect.pose.PoseFrame.timestampMs]와 같은 시계(부팅 뒤 지난 밀리초)입니다.
 * 이벤트 봉투(`eventId`, `sentAt`, `configVersion`)와 전송은 #112가 합니다. `occurredAt`은 [candidateAtMs]입니다.
 */
data class FallDetection(
    /** 낙상 후보 시각(하강과 각도 급변이 함께 나타난 때. `fall.require_lying`이 `false`이면 그런 동작 없이 서 있지 않은 자세가 된 때일 수 있음) */
    val candidateAtMs: Long,
    /** 무동작 확인을 통과해 확정한 때 */
    val confirmedAtMs: Long,
    val score: Double,
    val features: FallFeatures,
    val clip: List<SkeletonFrame>,
) {
    fun occurredAt(epochOffsetMs: Long): String = isoTime(candidateAtMs, epochOffsetMs)

    /**
     * contracts의 `FallDetectedPayload` 형식. [epochOffsetMs]는 기기 시각(1970년부터의 밀리초)에서 프레임 시계를 뺀 값입니다.
     * 좌표는 클립 형식 버전 2(`[x, y, z, 신뢰도]`, contracts `ClipLandmark`)로 싣습니다. x·y·신뢰도는 0~1로 자르고, z는 자르지 않습니다.
     */
    fun toPayload(epochOffsetMs: Long): JSONObject = JSONObject()
        .put("confirmedAt", isoTime(confirmedAtMs, epochOffsetMs))
        .put("score", score)
        .put("features", featuresJson())
        .put("clip", skeletonClipJson(clip, epochOffsetMs))

    /** `isSleepHours`는 취침 시간대를 알 때만 싣습니다(contracts 선택 칸). */
    private fun featuresJson(): JSONObject {
        val json = JSONObject()
            .put("hipDropSpeed", features.hipDropSpeed)
            .put("torsoAngleChangeDeg", features.torsoAngleChangeDeg)
            .put("torsoAngleChangeSec", features.torsoAngleChangeSec)
            .put("boxRatioFlipped", features.boxRatioFlipped)
            .put("stillSec", features.stillSec)
        features.isSleepHours?.let { json.put("isSleepHours", it) }
        return json
    }

    private fun isoTime(atMs: Long, epochOffsetMs: Long): String = Instant.ofEpochMilli(atMs + epochOffsetMs).toString()
}
