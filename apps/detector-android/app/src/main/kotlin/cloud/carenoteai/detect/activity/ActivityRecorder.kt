package cloud.carenoteai.detect.activity

import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.outbox.EventScheduler
import java.io.IOException
import java.security.GeneralSecurityException
import java.util.concurrent.TimeUnit

/**
 * [ActivityAccumulator]가 모은 값을 1분마다 저장하고, 시각이 끝나면 `ACTIVITY_BATCH`로 [submit]에 넘깁니다(03 F-DET-06, 이슈 #113).
 * 파일 읽기·쓰기는 [scheduler]의 스레드에서 합니다. 분석 스레드를 막지 않습니다.
 */
class ActivityRecorder(
    private val store: ActivityStore,
    private val scheduler: EventScheduler,
    private val deviceId: String,
    private val configVersion: () -> String?,
    private val submit: (PendingEvent) -> Unit,
    private val onStoreFailed: (Exception) -> Unit = {},
    private val accumulator: ActivityAccumulator = ActivityAccumulator(),
    /**
     * 기기 시각을 서버 시각으로 보정합니다(03 F-DET-07 4번). 기기 시계가 서버보다 `device.clock_skew_max_sec` 넘게 빠르면
     * 정각에 보낸 묶음을 서버가 "아직 오지 않은 시각"으로 거절하므로, 칸 나누기와 닫기에 보정한 시각을 씁니다.
     */
    private val toServerMs: (Long) -> Long = { it },
) {
    @Volatile
    private var savedMinute: Long? = null

    @Volatile
    private var isDiscarded = false

    /** 저장해 둔 묶음을 이어 갑니다. 서비스가 켜질 때 한 번 부릅니다. */
    fun start() = scheduler.execute { guarded { store.load(deviceId)?.let(accumulator::restore) } }

    /** 분석 스레드에서 판정이 끝난 프레임마다 부릅니다. */
    fun onFrame(deviceEpochMs: Long, posture: Posture, isPersonSeen: Boolean, isMoved: Boolean, cancelledTotal: Int) {
        if (isDiscarded) return
        val nowEpochMs = toServerMs(deviceEpochMs)
        accumulator.onFrame(nowEpochMs, posture, isPersonSeen, isMoved, cancelledTotal)?.let { send(it) }
        val minute = TimeUnit.MILLISECONDS.toMinutes(nowEpochMs)
        if (savedMinute == minute) return
        savedMinute = minute
        scheduler.execute { guarded { saveCurrent() } }
    }

    /** 주기적으로 부릅니다. 프레임이 끊겨도 끝난 시각의 묶음을 보냅니다. */
    fun tick(deviceEpochMs: Long) {
        accumulator.closeIfEnded(toServerMs(deviceEpochMs))?.let { send(it) }
    }

    fun shutdown() {
        scheduler.execute { guarded { saveCurrent() } }
        scheduler.shutdown()
    }

    /** 기기 토큰이 폐기된 때: 모으던 것을 지우고 더 받지 않습니다(G-54). */
    fun discard() {
        isDiscarded = true
        scheduler.execute { guarded { store.clear() } }
        scheduler.shutdown()
    }

    private fun send(hour: ActivityHour) {
        // 설정이 없으면 이벤트에 실을 버전이 없어 보내지 않습니다(감지를 시작하지 않은 상태).
        val version = configVersion() ?: return
        submit(PendingEvent.activityBatch(hour, version))
        // 다음 시각의 것을 이미 저장했을 수 있으므로, 지금 모으는 것이 있으면 그것으로 덮고 없으면 지웁니다.
        scheduler.execute { guarded { if (!saveCurrent()) store.clear() } }
    }

    /**
     * 모으는 것이 있으면 저장합니다. 저장 스레드에서만 부릅니다. 버린 뒤에 줄에 들어온 일은 아무것도 쓰지 않습니다(G-54).
     * 저장했으면 `true`
     */
    private fun saveCurrent(): Boolean {
        if (isDiscarded) return false
        val current = accumulator.snapshot() ?: return false
        store.save(current, deviceId)
        return true
    }

    private fun guarded(block: () -> Unit) {
        try {
            block()
        } catch (e: IOException) {
            onStoreFailed(e)
        } catch (e: GeneralSecurityException) {
            onStoreFailed(e)
        } catch (e: RuntimeException) {
            // Keystore가 ProviderException 등 실행 예외로 실패하는 경우
            onStoreFailed(e)
        }
    }
}
