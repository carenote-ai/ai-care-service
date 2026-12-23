package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.judge.FallDebug
import cloud.carenoteai.detect.judge.FallPeak
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.pose.PoseFrame
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** 스켈레톤 보기(`DT-040` 숨은 메뉴, 이슈 #661)가 그리는 한 프레임. 화면 그리기 전용이며 저장하거나 보내지 않습니다. */
data class SkeletonSnapshot(
    val frame: PoseFrame,
    /** 판정이 다수결로 확정한 자세. 판정하지 않은 프레임이면 null */
    val posture: Posture?,
    /** 최근 1초 동안 실제로 추론한 프레임 수. 붙인 뒤 첫 1초가 차기 전에는 낮게 세어지므로 null(측정 중) */
    val inferenceFps: Int?,
    /** 이 프레임까지의 낙상 의심 점수와 근거. 판정하지 않은 프레임이면 null */
    val fall: FallDebug? = null,
    /** 최근 [SkeletonPreview.PEAK_WINDOW_MS] 동안 점수가 가장 높았던 때의 값 */
    val peak: FallDebug? = null,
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
    private val peak = FallPeak(PEAK_WINDOW_MS)

    @Volatile
    private var onAvailable: (() -> Unit)? = null

    /** 붙일 때 켜고, 분석 스레드가 다음 프레임에서 fps 측정을 처음부터 시작합니다([FpsMeter]는 분석 스레드에서만 만짐). */
    @Volatile
    private var isFpsResetPending = false

    val isAttached: Boolean get() = onAvailable != null

    /** 화면 스레드에서 부릅니다. [onAvailable]은 분석 스레드에서 불리므로 화면 스레드로 넘겨서 [take]를 부르게 합니다. */
    fun attach(onAvailable: () -> Unit) {
        latest.set(null)
        isNotifyPending.set(false)
        isFpsResetPending = true
        this.onAvailable = onAvailable
    }

    /** 화면이 안 보이거나 스켈레톤 보기를 끌 때 부릅니다. 남은 값은 버립니다. */
    fun detach() {
        onAvailable = null
        latest.set(null)
        isNotifyPending.set(false)
    }

    /** 분석 스레드에서 판정을 마친 뒤 부릅니다. 화면이 없으면 바로 false를 돌려줍니다. */
    fun offer(frame: PoseFrame, posture: Posture?, uptimeMs: Long, fall: FallDebug? = null): Boolean {
        val notify = onAvailable ?: return false
        if (isFpsResetPending) {
            isFpsResetPending = false
            fps.reset()
            peak.reset()
        }
        latest.set(SkeletonSnapshot(frame, posture, fps.add(uptimeMs), fall, fall?.let(peak::add)))
        if (isNotifyPending.compareAndSet(false, true)) notify()
        return true
    }

    /** 화면 스레드에서 가장 최근 값을 꺼냅니다. 새 값이 없으면 null */
    fun take(): SkeletonSnapshot? {
        isNotifyPending.set(false)
        return latest.getAndSet(null)
    }

    companion object {
        /** 가장 높았던 점수를 남겨 두는 시간. 넘어졌다가 일어나 화면을 볼 만큼입니다. */
        const val PEAK_WINDOW_MS = 20_000L // 숫자 허용: 화면 표시 전용이라 서버 설정이 아님
    }
}

/**
 * 최근 [windowMs] 안에 들어온 프레임 수. 한 스레드(분석 스레드)에서만 씁니다.
 * 처음(또는 [reset] 뒤) 첫 프레임부터 [windowMs]가 지나기 전에는 창이 덜 차 낮게 세어지므로 null을 돌려줍니다.
 */
class FpsMeter(private val windowMs: Long) {
    private val times = ArrayDeque<Long>()
    private var startedAtMs: Long? = null

    fun reset() {
        times.clear()
        startedAtMs = null
    }

    fun add(atMs: Long): Int? {
        val started = startedAtMs ?: atMs.also { startedAtMs = it }
        times.addLast(atMs)
        while (times.first() <= atMs - windowMs) times.removeFirst()
        return if (atMs - started >= windowMs) times.size else null
    }
}
