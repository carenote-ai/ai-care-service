package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.pose.PoseFrame
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** 스켈레톤 보기(`DT-040` 숨은 메뉴, 이슈 #661)가 그리는 한 프레임. 화면 그리기 전용이며 저장하거나 보내지 않습니다. */
data class SkeletonSnapshot(
    val frame: PoseFrame,
    /** 판정이 다수결로 확정한 자세. 판정하지 않은 프레임이면 null */
    val posture: Posture?,
    /** 최근 1초 동안 실제로 추론한 프레임 수 */
    val inferenceFps: Int,
) {
    val isPersonDetected: Boolean get() = frame.landmarks.isNotEmpty()
}

/**
 * 감지 서비스(분석 스레드) → `DT-040` 화면(화면 스레드)으로 스켈레톤 보기 값을 넘깁니다.
 * - 가장 최근 값 하나만 덮어쓰고 쌓지 않습니다. 화면에 "새 값 있음"을 알리는 것도 화면이 꺼내기 전까지 한 번뿐이라, 화면이 느려도 분석 스레드는 기다리지 않습니다.
 * - 화면이 붙어 있지 않으면(스켈레톤 보기가 꺼졌거나 화면이 안 보임) 값을 만들지도 알리지도 않습니다.
 * - 켜짐 상태는 저장하지 않습니다. 앱을 다시 켜면 꺼진 상태로 시작합니다.
 */
class SkeletonPreview(fpsWindowMs: Long) {
    private val latest = AtomicReference<SkeletonSnapshot?>(null)
    private val isNotifyPending = AtomicBoolean(false)
    private val fps = FpsMeter(fpsWindowMs)

    @Volatile
    private var onAvailable: (() -> Unit)? = null

    val isAttached: Boolean get() = onAvailable != null

    /** 화면 스레드에서 부릅니다. [onAvailable]은 분석 스레드에서 불리므로 화면 스레드로 넘겨서 [take]를 부르게 합니다. */
    fun attach(onAvailable: () -> Unit) {
        latest.set(null)
        isNotifyPending.set(false)
        this.onAvailable = onAvailable
    }

    /** 화면이 안 보이거나 스켈레톤 보기를 끌 때 부릅니다. 남은 값은 버립니다. */
    fun detach() {
        onAvailable = null
        latest.set(null)
        isNotifyPending.set(false)
    }

    /** 분석 스레드에서 판정을 마친 뒤 부릅니다. 화면이 없으면 바로 false를 돌려줍니다. */
    fun offer(frame: PoseFrame, posture: Posture?, uptimeMs: Long): Boolean {
        val notify = onAvailable ?: return false
        latest.set(SkeletonSnapshot(frame, posture, fps.add(uptimeMs)))
        if (isNotifyPending.compareAndSet(false, true)) notify()
        return true
    }

    /** 화면 스레드에서 가장 최근 값을 꺼냅니다. 새 값이 없으면 null */
    fun take(): SkeletonSnapshot? {
        isNotifyPending.set(false)
        return latest.getAndSet(null)
    }
}

/** 최근 [windowMs] 안에 들어온 프레임 수. 한 스레드(분석 스레드)에서만 씁니다. */
class FpsMeter(private val windowMs: Long) {
    private val times = ArrayDeque<Long>()

    fun add(atMs: Long): Int {
        times.addLast(atMs)
        while (times.first() <= atMs - windowMs) times.removeFirst()
        return times.size
    }
}
