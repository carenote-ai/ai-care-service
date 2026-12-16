package cloud.carenoteai.detect.activity

import cloud.carenoteai.detect.judge.Posture
import java.util.concurrent.TimeUnit

private val MINUTE_MS = TimeUnit.MINUTES.toMillis(1)
private val HOUR_MS = TimeUnit.HOURS.toMillis(1)
private val SECOND_MS = TimeUnit.SECONDS.toMillis(1)

/** contracts `ActivityBatchPayload.buckets`의 칸 수(1분 단위, 1시간). */
val MINUTES_PER_HOUR = TimeUnit.HOURS.toMinutes(1).toInt()

/**
 * 1분 동안 잰 값. 시간은 밀리초입니다. [movedSeconds]의 n번째 비트는 그 분의 n초에 움직임이 있었다는 뜻입니다.
 */
data class ActivityMinute(
    val standingMs: Long = 0,
    val sittingMs: Long = 0,
    val lyingMs: Long = 0,
    val absentMs: Long = 0,
    val movedSeconds: Long = 0,
)

/** 1시간 묶음. [hourStartEpochMs]는 정각입니다(서버가 정각만 받음). */
data class ActivityHour(
    val hourStartEpochMs: Long,
    val minutes: List<ActivityMinute>,
    val cancelledFallCandidates: Int,
) {
    val hourEndEpochMs: Long get() = hourStartEpochMs + HOUR_MS
}

/**
 * 판정이 끝난 프레임을 1분 칸에 모아 1시간 묶음을 만듭니다(03 F-DET-06 1·2번, 이슈 #113). 좌표는 받지도 남기지도 않습니다.
 * - 앞 프레임부터 이 프레임까지의 시간을 이 프레임의 자세에 더합니다. 1초보다 오래 비었거나(카메라가 멈춤 등) 분이 바뀐 앞부분은 세지 않습니다.
 *   그래서 한 분의 합은 60초를 넘지 않습니다.
 * - 사람이 보이지 않으면 "화면에 없음"입니다. 사람은 보이는데 자세를 모르면(`UNKNOWN`) 어느 칸에도 더하지 않습니다.
 * - 활동량 지수는 그 분에서 움직임이 있었던 초의 비율(0~1)입니다. 명세에 계산 기준이 없어 PoC(#5)에서 고칩니다(부록 B 52번).
 * 분석 스레드와 heartbeat 스레드가 함께 써서 잠급니다.
 */
class ActivityAccumulator {
    private var hourStartMs: Long? = null
    private var minutes = emptyMinutes()
    private var cancelled = 0
    private var lastFrameMs: Long? = null

    /** 마지막으로 본 판정기의 취소 누적 수. 설정이 바뀌어 판정기를 새로 만들면 0부터 다시 셉니다. */
    private var lastCancelledTotal = 0

    /** 저장해 둔 이번 시각의 묶음을 이어 갑니다(서비스가 다시 켜진 때). 이미 모으는 중이면 아무것도 하지 않습니다. */
    @Synchronized
    fun restore(hour: ActivityHour) {
        if (hourStartMs != null || hour.minutes.size != MINUTES_PER_HOUR) return
        hourStartMs = hour.hourStartEpochMs
        minutes = hour.minutes.toMutableList()
        cancelled = hour.cancelledFallCandidates
    }

    /**
     * 프레임 하나를 더합니다. 시각이 다음 시각으로 넘어갔으면 끝난 묶음을 돌려줍니다.
     * [posture]는 다수결 자세, [cancelledTotal]은 지금 판정기의 낙상 후보 취소 누적 수입니다.
     */
    @Synchronized
    fun onFrame(nowEpochMs: Long, posture: Posture, isPersonSeen: Boolean, isMoved: Boolean, cancelledTotal: Int): ActivityHour? {
        val finished = closeIfEnded(nowEpochMs)
        val hourStart = nowEpochMs - nowEpochMs.mod(HOUR_MS)
        if (hourStartMs != hourStart) {
            // 기기 시계가 앞 시각으로 돌아간 때도 여기로 옵니다. 아직 오지 않은 시각의 묶음은 서버가 받지 않으므로 버립니다.
            reset()
            hourStartMs = hourStart
        }
        cancelled += if (cancelledTotal >= lastCancelledTotal) cancelledTotal - lastCancelledTotal else cancelledTotal
        lastCancelledTotal = cancelledTotal

        val index = ((nowEpochMs - hourStart) / MINUTE_MS).toInt()
        val minuteStart = hourStart + index * MINUTE_MS
        val elapsed = lastFrameMs
            ?.takeIf { nowEpochMs > it && nowEpochMs - it <= SECOND_MS }
            ?.let { nowEpochMs - maxOf(it, minuteStart) }
            ?: 0
        lastFrameMs = nowEpochMs

        var minute = minutes[index]
        // 시계가 같은 분 안에서 뒤로 가면 센 구간을 다시 지납니다. 합이 60초를 넘으면 서버가 묶음 전체를 받지 않으므로 남은 만큼만 더합니다.
        val room = MINUTE_MS - (minute.standingMs + minute.sittingMs + minute.lyingMs + minute.absentMs)
        val counted = minOf(elapsed, room)
        minute = when {
            !isPersonSeen -> minute.copy(absentMs = minute.absentMs + counted)
            posture == Posture.STANDING -> minute.copy(standingMs = minute.standingMs + counted)
            posture == Posture.SITTING -> minute.copy(sittingMs = minute.sittingMs + counted)
            posture == Posture.LYING -> minute.copy(lyingMs = minute.lyingMs + counted)
            else -> minute
        }
        if (isMoved) {
            val second = ((nowEpochMs - minuteStart) / SECOND_MS).toInt()
            minute = minute.copy(movedSeconds = minute.movedSeconds or (1L shl second))
        }
        minutes[index] = minute
        return finished
    }

    /** 모으던 시각이 지났으면 그 묶음을 돌려주고 비웁니다. 프레임이 끊긴 때(카메라 실패 등)에도 보낼 수 있게 주기적으로 부릅니다. */
    @Synchronized
    fun closeIfEnded(nowEpochMs: Long): ActivityHour? {
        val current = snapshot() ?: return null
        if (nowEpochMs < current.hourEndEpochMs) return null
        reset()
        return current
    }

    /** 지금까지 모은 묶음. 모은 것이 없으면 `null` */
    @Synchronized
    fun snapshot(): ActivityHour? = hourStartMs?.let { ActivityHour(it, minutes.toList(), cancelled) }

    private fun reset() {
        hourStartMs = null
        minutes = emptyMinutes()
        cancelled = 0
    }

    private fun emptyMinutes() = MutableList(MINUTES_PER_HOUR) { ActivityMinute() }
}
