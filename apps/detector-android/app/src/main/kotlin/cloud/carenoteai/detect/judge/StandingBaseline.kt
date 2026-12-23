package cloud.carenoteai.detect.judge

import java.util.concurrent.TimeUnit

private val BASELINE_WINDOW_MS = TimeUnit.SECONDS.toMillis(2) // 숫자 허용: 명세 정의(하강 기준선을 잡는 마지막 2초, 03 F-DET-01)

/** 직전에 곧게 있던 모습. [footY]는 발 높이(하강 기준선), [height]는 그때 화면에 보인 신체 길이입니다. 단위는 영상 세로 길이 1입니다. */
data class Baseline(val footY: Double?, val height: Double) {
    /** 기준선에서 엉덩이까지의 높이(신체 길이 대비). 바닥에 가까울수록 0입니다. */
    fun hipHeightOf(body: BodyMeasure): Double? = footY?.let { (it - body.hip.anyPoint().y) / height }
}

/**
 * 하강 기준선: 몸통을 곧게 세우고 있던 마지막 2초의 발 높이와 신체 길이(가운데 값).
 * 곧게 있을 때마다 새로 잡으므로, 카메라가 움직이거나 사람이 가까이 왔다 멀어져 몸이 다른 크기로 보여도 다음 하강은 지금 크기로 잽니다.
 * 몸을 기울이거나 누운 동안에는 바꾸지 않아 넘어지는 동작은 넘어지기 직전의 모습과 견줍니다.
 * 신체 길이는 서 있고 발목이 보이면 어깨~발목 거리, 아니면 몸통 길이로 어림합니다.
 */
class StandingBaseline {
    private class Sample(val atMs: Long, val footY: Double?, val height: Double)

    private val samples = ArrayDeque<Sample>()

    /** 아직 곧게 있는 모습을 못 봤으면 null */
    var current: Baseline? = null
        private set

    fun update(atMs: Long, body: BodyMeasure, posture: Posture, uprightTorsoDeg: Double) {
        if (body.torsoDeg >= uprightTorsoDeg) return
        val standingHeight = if (posture == Posture.STANDING) body.shoulderToAnkle else null
        val height = standingHeight ?: bodyLengthFromTorso(body.torsoLength)
        if (height <= 0) return
        val footY = if (body.ankle.isSeen) body.ankle.anyPoint().y else null
        samples.addLast(Sample(atMs, footY, height))
        while (samples.first().atMs < atMs - BASELINE_WINDOW_MS) samples.removeFirst()
        current = Baseline(samples.mapNotNull { it.footY }.takeIf { it.isNotEmpty() }?.let(::middle), middle(samples.map { it.height }))
    }

    private fun middle(values: List<Double>): Double = values.sorted()[values.size / 2] // 숫자 허용: 가운데 자리
}
