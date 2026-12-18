package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.config.LyingRules
import cloud.carenoteai.detect.pose.PoseFrame
import java.time.Instant
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/** contracts `LyingRule`. 만족한 기준(03 F-DET-04 표) */
enum class LyingRuleKind {
    FLOOR,
    NON_BEDROOM,
    DAYTIME,
    SLEEP_BEDROOM,
    AFTER_RECOVERY,
}

/**
 * 누움 판정에 필요한 지금의 맥락. 값을 모르면(`null`) 그 값이 필요한 기준만 건너뜁니다.
 * - [isBedroom]: 이 카메라가 침실인지(`device.location`). 모르면 침실 외 기준과 취침 시간대 침실 기준을 건너뜁니다.
 * - [floorLineY]: 바닥 기준선(화면 높이 비율 0~1). 없으면 바닥 기준만 건너뜁니다(G-09, F-DET-04 2번).
 * - [isSleepHours]: 지금이 평소 취침 시간대인지(서버 시각 기준). 모르면 취침 시간대 침실 기준을 건너뛰고, 비취침 시간대 기준은 씁니다.
 * - [isRecoveryPending]: 회복 확인 대기 중인지(상태 조회의 `recoveryPending`, G-48)
 */
data class LyingContext(
    val isBedroom: Boolean?,
    val floorLineY: Double?,
    val isSleepHours: Boolean?,
    val isRecoveryPending: Boolean,
)

/** 확정한 누움 하나(03 F-DET-04 4번). 시각은 [cloud.carenoteai.detect.pose.PoseFrame.timestampMs]와 같은 시계입니다. */
data class LyingDetection(
    val rule: LyingRuleKind,
    /** 누움이 시작된 때 */
    val lyingSinceMs: Long,
    /** 기준을 채운 때 */
    val detectedAtMs: Long,
    /** 무동작이던 시간(초) */
    val stillSec: Double,
    /** 판정 직전 10초 좌표 */
    val clip: List<SkeletonFrame>,
) {
    fun occurredAt(epochOffsetMs: Long): String = isoTime(detectedAtMs, epochOffsetMs)

    /** contracts `LyingDetectedPayload` 형식 */
    fun toPayload(epochOffsetMs: Long): JSONObject = JSONObject()
        .put("rule", rule.name)
        .put("lyingSince", isoTime(lyingSinceMs, epochOffsetMs))
        .put("stillSec", stillSec)
        .put("clip", skeletonClipJson(clip, epochOffsetMs))

    private fun isoTime(atMs: Long, epochOffsetMs: Long): String = Instant.ofEpochMilli(atMs + epochOffsetMs).toString()
}

/**
 * 장시간 누움을 판정합니다(03 F-DET-04). 낙상 판정([FallJudge])과 따로 돌고, 같은 프레임의 자세·위치([JudgedFrame])를 받아 씁니다.
 *
 * - 누움: 다수결로 확정한 자세가 `LYING`. 서 있거나 앉으면 누움 구간이 끝나고 다시 셉니다. 사람이 안 보이는 프레임(`UNKNOWN`)은 건너뛰고,
 *   `lying.still_window_sec`보다 오래 안 보이면 구간을 끝냅니다(외출·화장실은 다루지 않음).
 * - 무동작: 무동작을 세기 시작한 자리에서 어깨·엉덩이가 움직인 양이 신체 길이의 `lying.still_move_ratio` 미만. 움직인 프레임에서 그 자리부터 다시 셉니다.
 *   어느 기준이든 무동작이 `lying.still_window_sec`(60초)은 이어져야 확정합니다(03 F-DET-04 1번). 기준 시간이 이보다 짧게 설정돼도 이 구간보다 먼저 보내지 않습니다.
 * - 기준 다섯 개([LyingRuleKind])는 [LyingContext]로 정하고, 같은 프레임에 둘 이상 만족하면 회복 확인 → 바닥 → 침실 외 → 취침 시간대 침실 → 비취침 시간대 순으로 하나만 고릅니다.
 * - 같은 누움 구간에서는 한 번만 확정합니다. 사건이 끝나면 부르는 쪽이 [restart]로 구간을 새로 셉니다(F-DET-04 4번).
 *
 * 카메라·Android·기기 시계를 쓰지 않아 같은 입력이면 같은 결과가 나옵니다.
 */
class LyingJudge(private var rules: LyingRules, private var stillMoveRatio: Double, clipSec: Double) {
    private val buffer = SkeletonRingBuffer(clipSec)

    /** 무동작을 세기 시작한 자리. 이 자리에서 `lying.still_move_ratio` 이상 움직이면 그 자리에서 다시 셉니다. */
    private var stillAnchor: BodyPosition? = null
    private var lyingSinceMs: Long? = null
    private var stillSinceMs: Long = 0
    private var lastSeenMs: Long = 0
    private var isDetected = false
    private var lastFrameMs: Long? = null

    /** 판정 값을 바꿉니다. 누움 구간은 이어 갑니다. */
    @Synchronized
    fun update(rules: LyingRules, stillMoveRatio: Double, clipSec: Double) {
        this.rules = rules
        this.stillMoveRatio = stillMoveRatio
        buffer.lengthSec = clipSec
    }

    /** 누움 구간을 새로 셉니다. 사건이 끝나면 부릅니다(닫은 뒤에도 누워 있으면 다시 알리게 함). */
    @Synchronized
    fun restart() {
        lyingSinceMs = null
        stillAnchor = null
        isDetected = false
    }

    /** 프레임 하나를 판정합니다. 시각이 앞 프레임보다 늦지 않으면 버립니다. 기준을 채운 프레임에서만 [LyingDetection]을 돌려줍니다. */
    @Synchronized
    fun onFrame(frame: PoseFrame, judged: JudgedFrame, context: LyingContext): LyingDetection? {
        val now = judged.atMs
        if (lastFrameMs.let { it != null && now <= it }) {
            return null
        }
        lastFrameMs = now
        buffer.add(SkeletonFrame(now, judged.posture, frame.landmarks))

        when (judged.posture) {
            Posture.STANDING, Posture.SITTING -> {
                restart()
                return null
            }
            Posture.UNKNOWN -> {
                if (lyingSinceMs != null && now - lastSeenMs > windowMs()) restart()
                return null
            }
            Posture.LYING -> Unit
        }

        // 카메라 재시작 등으로 프레임 자체가 오래 끊겼다가 다시 누움이 오면 옛 구간을 잇지 않고 새로 셉니다.
        if (lyingSinceMs != null && now - lastSeenMs > windowMs()) restart()
        val since = lyingSinceMs ?: now.also {
            lyingSinceMs = it
            stillSinceMs = it
        }
        lastSeenMs = now
        trackMovement(now, judged)
        if (isDetected) {
            return null
        }
        val stillMs = now - stillSinceMs
        if (stillMs < windowMs()) {
            return null
        }
        val rule = firstSatisfied(stillMs, judged, context) ?: return null
        isDetected = true
        return LyingDetection(rule, since, now, roundFeature(stillMs / MS_PER_SEC), buffer.last(clipSecOf()))
    }

    private fun windowMs(): Long = secToMs(rules.stillWindowSec)

    private fun clipSecOf(): Double = buffer.lengthSec

    /** 무동작을 세기 시작한 자리에서 움직였으면 무동작 시간을 지금부터 다시 셉니다. 견줄 같은 관절이 없는 프레임은 움직인 것으로 보지 않습니다. */
    private fun trackMovement(now: Long, judged: JudgedFrame) {
        val position = judged.position
        val length = judged.bodyLength
        if (position == null || length == null) {
            return
        }
        val anchor = stillAnchor
        if (anchor == null) {
            stillAnchor = position
            return
        }
        val movement = position.movementFrom(anchor, length)
        if (movement != null && movement >= stillMoveRatio) {
            stillSinceMs = now
            stillAnchor = position
        } else {
            // 가려졌던 쪽이 처음 보이면 그 자리를 기준에 더합니다. 이미 아는 쪽의 기준은 바꾸지 않아 조금씩 움직인 것도 쌓입니다.
            stillAnchor = anchor.fillFrom(position)
        }
    }

    private fun firstSatisfied(stillMs: Long, judged: JudgedFrame, context: LyingContext): LyingRuleKind? = when {
        context.isRecoveryPending && stillMs >= minToMs(rules.afterRecoveryStillMin) -> LyingRuleKind.AFTER_RECOVERY
        isOnFloor(judged, context) && stillMs >= minToMs(rules.floorStillMin) -> LyingRuleKind.FLOOR
        context.isBedroom == false && stillMs >= minToMs(rules.nonBedroomStillMin) -> LyingRuleKind.NON_BEDROOM
        context.isBedroom == true && context.isSleepHours == true && stillMs >= minToMs(rules.sleepStillMin) -> LyingRuleKind.SLEEP_BEDROOM
        context.isSleepHours != true && stillMs >= minToMs(rules.daytimeStillMin) -> LyingRuleKind.DAYTIME
        else -> null
    }

    /** 엉덩이 높이가 바닥 기준선 근처인지. 기준선이 없거나 이 프레임에서 엉덩이가 안 보이면 거짓이라 바닥 기준만 건너뜁니다. */
    private fun isOnFloor(judged: JudgedFrame, context: LyingContext): Boolean {
        val line = context.floorLineY ?: return false
        val hip = judged.position?.hip?.takeIf { it.isSeen }?.anyPoint() ?: return false
        return kotlin.math.abs(hip.y - line) <= rules.floorMarginRatio
    }

    private fun minToMs(min: Double): Long = Math.round(min * TimeUnit.MINUTES.toMillis(1))
}
