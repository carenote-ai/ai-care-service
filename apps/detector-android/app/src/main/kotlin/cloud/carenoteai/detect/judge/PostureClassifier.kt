package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.config.DetectionRules

/** 프레임 하나의 자세 분류(03 F-DET-01 표). 튐을 없애는 다수결은 [PostureVote]가 합니다. */
class PostureClassifier(private val rules: DetectionRules) {
    fun classify(body: BodyMeasure?): Posture = when {
        body == null -> Posture.UNKNOWN
        body.torsoDeg >= rules.lyingTorsoDeg -> if (body.isLandscape) Posture.LYING else Posture.UNKNOWN // 표에 없는 경우: 기울었지만 박스가 세로형
        isStanding(body) -> Posture.STANDING
        else -> Posture.SITTING
    }

    /** 무릎이 둘 다 안 보이면 서 있는지 알 수 없으므로 `STANDING`이 아닙니다(표에 따라 `SITTING`). */
    private fun isStanding(body: BodyMeasure): Boolean =
        body.torsoDeg < rules.standingTorsoDeg && body.thighVerticalRatio.let { it != null && it >= rules.standingThighRatio }
}

/** 최근 `posture.vote_window_sec` 동안 가장 많이 나온 자세. 같은 수이면 더 최근에 나온 자세입니다. 구간은 프레임 수가 아니라 시각으로 자릅니다. */
class PostureVote(windowSec: Double) {
    private val windowMs = secToMs(windowSec)
    private val recent = ArrayDeque<Pair<Long, Posture>>()

    fun add(atMs: Long, posture: Posture): Posture {
        recent.addLast(atMs to posture)
        while (recent.first().first < atMs - windowMs) {
            recent.removeFirst()
        }
        val counts = recent.groupingBy { it.second }.eachCount()
        val most = counts.values.max()
        return recent.last { counts[it.second] == most }.second
    }
}
