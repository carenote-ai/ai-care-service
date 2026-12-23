package cloud.carenoteai.detect.judge

import java.util.concurrent.TimeUnit

// 03 F-DET-01 "계산 기준" 표가 용어의 정의로 적은 숫자입니다. 설정 키가 없고, 키를 새로 지어내지 않으므로 여기에만 둡니다(PR 본문 "확인이 필요한 점").
private val BODY_LENGTH_WINDOW_MS = TimeUnit.MINUTES.toMillis(10) // 숫자 허용: 명세 정의(신체 길이를 보는 최근 10분)
private const val TORSO_TO_BODY_RATIO = 2.6 // 숫자 허용: 명세 정의(서 있는 모습을 못 봤을 때 어깨~엉덩이의 2.6배)
private const val FULL_ACTIVITY_MOVEMENT = 3.0 // 숫자 허용: 명세 정의(활동량 지수 1이 되는 1분 이동량 합)

/** 활동량 지수(1분): 그 1분의 이동량 합을 3.0으로 나눠 0~1로 자른 값. 1분 묶음은 활동 요약(#113)이 만듭니다. */
fun activityIndex(movementSum: Double): Double = (movementSum / FULL_ACTIVITY_MOVEMENT).coerceIn(0.0, 1.0)

/** 몸통 길이로 어림한 신체 길이. 하강 기준선([StandingBaseline])도 씁니다. */
internal fun bodyLengthFromTorso(torsoLength: Double): Double = torsoLength * TORSO_TO_BODY_RATIO

/**
 * 신체 길이: 최근 10분 동안 본 어깨 중심~발목 중심 거리의 최댓값.
 * 서 있는 모습을 본 적이 없으면 어깨 중심~엉덩이 중심 거리 최댓값의 2.6배입니다.
 */
class BodyLength {
    private val standing = SlidingMax(BODY_LENGTH_WINDOW_MS)
    private val torso = SlidingMax(BODY_LENGTH_WINDOW_MS)

    fun update(atMs: Long, body: BodyMeasure, posture: Posture): Double? {
        if (posture == Posture.STANDING) {
            body.shoulderToAnkle?.let { standing.add(atMs, it) }
        }
        torso.add(atMs, body.torsoLength)
        return (standing.max(atMs) ?: torso.max(atMs)?.let(::bodyLengthFromTorso))?.takeIf { it > 0 }
    }
}

/** 시간 구간 안의 최댓값. 더 큰 값이 뒤에 오면 앞 값은 다시 최댓값이 될 수 없으므로 버립니다. */
private class SlidingMax(private val windowMs: Long) {
    private val kept = ArrayDeque<Pair<Long, Double>>()

    fun add(atMs: Long, value: Double) {
        while (kept.isNotEmpty() && kept.last().second <= value) {
            kept.removeLast()
        }
        kept.addLast(atMs to value)
    }

    fun max(nowMs: Long): Double? {
        while (kept.isNotEmpty() && kept.first().first < nowMs - windowMs) {
            kept.removeFirst()
        }
        return kept.firstOrNull()?.second
    }
}
