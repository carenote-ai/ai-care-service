package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.config.DetectionRules

/** `fall.torso_change_window_sec` 동안의 넘어지는 동작. 값은 서버로 보내는 자릿수로 반올림돼 있습니다. */
data class FallMotion(
    /** 그 구간에서 가장 빠른 엉덩이 중심 하강 속도(신체 길이/초) */
    val hipDropSpeed: Double,
    /** 그 구간에서 몸통이 수직에서 수평 쪽으로 가장 크게 기운 각도와 걸린 시간 */
    val torsoChangeDeg: Double,
    val torsoChangeSec: Double,
    val isBoxFlipped: Boolean,
) {
    fun strongest(other: FallMotion): FallMotion {
        val torso = if (other.torsoChangeDeg > torsoChangeDeg) other else this
        return FallMotion(
            hipDropSpeed = maxOf(hipDropSpeed, other.hipDropSpeed),
            torsoChangeDeg = torso.torsoChangeDeg,
            torsoChangeSec = torso.torsoChangeSec,
            isBoxFlipped = isBoxFlipped || other.isBoxFlipped,
        )
    }
}

/** 사람이 보인 프레임의 움직임 기록. 하강, 각도 변화, 박스 전환, 위치를 시간 기준으로 잽니다. */
internal class MotionTrack(var rules: DetectionRules) {
    /**
     * [hipY]와 [torsoDeg]는 앞 표본에 같은 점끼리 잰 변화를 더해 온 값입니다. 절댓값에는 뜻이 없고 표본끼리의 차이만 씁니다.
     * 한쪽이 가려졌다 보였다 해서 기준점이 바뀌어도 값이 튀지 않습니다.
     */
    private class Sample(val atMs: Long, val body: BodyMeasure, val posture: Posture, val hipY: Double, val torsoDeg: Double, val hipDropSpeed: Double)

    private val hipWindowMs get() = secToMs(rules.hipDropWindowSec)
    private val fallWindowMs get() = secToMs(rules.torsoChangeWindowSec)
    private val voteWindowMs get() = secToMs(rules.voteWindowSec)
    private val keepMs get() = maxOf(hipWindowMs, fallWindowMs, voteWindowMs)
    private val samples = ArrayDeque<Sample>()

    /** [standingHeight]는 하강 거리를 나누는 길이입니다. 직전에 곧게 있던 모습([StandingBaseline])에서 잽니다. */
    fun add(atMs: Long, body: BodyMeasure, posture: Posture, standingHeight: Double) {
        val hipY = follow(0.0, { it.hipY }, { body.hip.shiftFrom(it.hip)?.y }, { body.hip.anyPoint().y - it.hip.anyPoint().y })
        val torsoDeg = follow(body.torsoDeg, { it.torsoDeg }, { body.torsoDegChangeFrom(it) }, { body.torsoDeg - it.torsoDeg })
        val dropSpeed = hipYAt(atMs - hipWindowMs, atMs, hipY)
            ?.let { (hipY - it) / standingHeight / rules.hipDropWindowSec }
            ?: 0.0
        samples.addLast(Sample(atMs, body, posture, hipY, torsoDeg, roundFeature(dropSpeed)))
        // 구간 시작 바로 앞 표본 하나는 남겨 구간 시작의 높이를 잇는 데 씁니다.
        while (samples.size > 1 && samples[1].atMs <= atMs - keepMs) {
            samples.removeFirst()
        }
    }

    /**
     * 같은 점을 견줄 수 있는 가장 가까운 앞 표본에서 이어 갑니다.
     * 그런 표본이 없으면(왼쪽만 보이다 넘어지며 바로 오른쪽만 보임) 바로 앞 표본과 서로 다른 쪽 점으로 견줍니다([crossChange]).
     * 좌우 몸통 선은 거의 평행하고 좌우 엉덩이 높이 차이는 엉덩이 너비 안이라, 쪽이 바뀌는 것만으로 낙상 기준(60°, 신체 길이의 0.3)에 닿지는 않습니다.
     */
    private fun follow(first: Double, value: (Sample) -> Double, change: (BodyMeasure) -> Double?, crossChange: (BodyMeasure) -> Double): Double {
        val last = samples.lastOrNull() ?: return first
        return samples.asReversed().firstNotNullOfOrNull { sample -> change(sample.body)?.let { value(sample) + it } }
            ?: (value(last) + crossChange(last.body))
    }

    /**
     * [atMs]의 엉덩이 높이. 앞뒤 표본 사이를 이어 구합니다.
     * 하강 속도를 늘 `fall.hip_drop_window_sec` 길이로 재므로 fps가 달라져도 값이 같고, 사람을 놓친 사이의 하강은 놓친 시간에 고르게 나눠집니다.
     */
    private fun hipYAt(atMs: Long, nextMs: Long, nextY: Double): Double? {
        val index = samples.indexOfLast { it.atMs <= atMs }
        if (index < 0) {
            return null
        }
        val before = samples[index]
        val after = samples.getOrNull(index + 1)
        val (afterMs, afterY) = if (after != null) after.atMs to after.hipY else nextMs to nextY
        val ratio = (atMs - before.atMs).toDouble() / (afterMs - before.atMs)
        return before.hipY + (afterY - before.hipY) * ratio
    }

    /** 지금 프레임까지 `fall.torso_change_window_sec` 안의 동작. 지금 사람이 보이지 않으면 마지막으로 보인 프레임들로 봅니다. */
    fun motion(now: Long): FallMotion? {
        val window = samples.filter { it.atMs >= now - fallWindowMs }
        if (window.isEmpty()) {
            return null
        }
        var changeDeg = 0.0
        var changeMs = 0L
        var upright: Sample? = null
        var hasPortrait = false
        var isFlipped = false
        for (sample in window) {
            upright?.let {
                val deg = sample.torsoDeg - it.torsoDeg
                if (deg > changeDeg) {
                    changeDeg = deg
                    changeMs = sample.atMs - it.atMs
                }
            }
            // 이미 누워 있던 사람의 관절이 한순간 튄 것을 낙상으로 보지 않도록, 누움이 아닌 자세에서 시작한 변화만 셉니다.
            if (sample.posture != Posture.LYING && (upright == null || sample.torsoDeg <= upright.torsoDeg)) {
                upright = sample
            }
            isFlipped = isFlipped || (hasPortrait && sample.body.isLandscape)
            hasPortrait = hasPortrait || sample.body.isPortrait
        }
        return FallMotion(
            hipDropSpeed = window.maxOf { it.hipDropSpeed },
            torsoChangeDeg = roundFeature(changeDeg),
            torsoChangeSec = roundFeature(changeMs / MS_PER_SEC),
            isBoxFlipped = isFlipped,
        )
    }

    /** 자세 다수결과 같은 구간(`posture.vote_window_sec`)의 가운데 값 위치. 한 프레임이 튀어도 움직인 것으로 보지 않습니다. */
    fun position(now: Long): BodyPosition? {
        val recent = samples.filter { it.atMs >= now - voteWindowMs }.map { it.body }
        if (recent.isEmpty()) {
            return null
        }
        return BodyPosition(
            shoulder = SidePair(median(recent.mapNotNull { it.shoulder.left }), median(recent.mapNotNull { it.shoulder.right })),
            hip = SidePair(median(recent.mapNotNull { it.hip.left }), median(recent.mapNotNull { it.hip.right })),
        )
    }

    private fun median(points: List<Point>): Point? =
        if (points.isEmpty()) null else Point(middle(points.map { it.x }), middle(points.map { it.y }))

    private fun middle(values: List<Double>): Double = values.sorted()[values.size / 2] // 숫자 허용: 가운데 자리
}
