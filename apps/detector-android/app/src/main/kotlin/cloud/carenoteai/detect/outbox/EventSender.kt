package cloud.carenoteai.detect.outbox

import cloud.carenoteai.detect.api.DeviceEventTransport
import cloud.carenoteai.detect.api.EventSendResult
import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/** [EventSender]가 일을 넘기는 실행기. 모든 일은 한 스레드에서 차례로 돕니다. 시험에서는 손으로 돌리는 가짜를 씁니다. */
interface EventScheduler {
    fun execute(task: () -> Unit)

    fun schedule(delayMs: Long, task: () -> Unit)

    fun shutdown()
}

class SingleThreadEventScheduler : EventScheduler {
    private val executor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()

    override fun execute(task: () -> Unit) {
        if (!executor.isShutdown) executor.execute(task)
    }

    override fun schedule(delayMs: Long, task: () -> Unit) {
        if (!executor.isShutdown) executor.schedule(task, delayMs, TimeUnit.MILLISECONDS)
    }

    override fun shutdown() {
        executor.shutdown()
    }
}

/**
 * 감지 이벤트를 보내고, 실패하면 같은 `eventId`로 간격을 늘려 가며 다시 보냅니다(03 F-DET-03 1·6번, 이슈 #112 할 일 1~4번).
 * - 낙상·누움 기록([cloud.carenoteai.detect.api.DeviceEventType.isRetained])은 먼저 암호화 보관함에 쌓고 바로 보냅니다.
 *   받거나(2xx) 다시 보내도 받지 않을 응답(400 `VALIDATION_FAILED`, 409 `RECIPIENT_NOT_ACTIVE`·`EVENT_TOO_OLD`)이면 지웁니다.
 * - 연결 실패·5xx·그 밖의 401은 [RetryBackoff] 간격(1초 → 2초 → 4초 … 60초)으로 다시 보냅니다. 감지는 계속합니다.
 *   서버에 닿았는데 실패한 기록(5xx 등)은 남겨 두고 다음 기록을 보냅니다. 한 기록 때문에 새 낙상이 막히지 않게 하기 위해서입니다.
 *   서버에 닿지 못하면(연결 실패) 뒤 기록도 닿지 못하므로 거기서 멈춥니다.
 * - 보관함에 쓰지 못하면(Keystore·디스크 오류) [Listener.onStoreFailed]를 부르고 그 기록을 한 번 바로 보냅니다.
 * - 401 `DEVICE_TOKEN_REVOKED`면 보관함을 지우고 멈춘 뒤 [Listener.onTokenRevoked]를 부릅니다(G-54). 감지를 멈추는 일은 부른 쪽이 합니다.
 * - 쌓지 않는 종류(섀도 기록 전용 메시지 등)는 한 번만 보내고 결과와 관계없이 버립니다(F-DET-02). 감지를 멈추거나 늦추지 않습니다.
 */
class EventSender(
    private val outbox: EventOutbox,
    private val transport: DeviceEventTransport,
    private val credentials: () -> DeviceCredentials?,
    private val clock: () -> Long,
    private val scheduler: EventScheduler,
    private val listener: Listener,
) {
    interface Listener {
        /** 서버가 받음. 낙상이면 사건 ID와 사건 모드 시작 지시가 실립니다(#122가 씀). */
        fun onAccepted(event: PendingEvent, result: EventSendResult.Accepted)

        /** 다시 보내지 않고 지운 기록. 오류 코드만 남깁니다. */
        fun onRejected(event: PendingEvent, result: EventSendResult.Rejected)

        /** 보관함에 쓰지 못함. 그 기록은 한 번만 보내고 실패하면 다시 보내지 못합니다. 예외 종류만 남깁니다. */
        fun onStoreFailed(event: PendingEvent, error: Exception)

        /** 401 `DEVICE_TOKEN_REVOKED`. 보관함은 이미 비웠습니다. */
        fun onTokenRevoked()
    }

    private var failures = 0
    private var isRetryScheduled = false
    private var isStopped = false

    /** 이벤트를 넘깁니다. 낙상·누움 기록은 보관함에 쌓은 뒤 쌓인 것을 오래된 것부터 보냅니다. */
    fun submit(event: PendingEvent) = scheduler.execute {
        if (isStopped) return@execute
        if (!event.type.isRetained) {
            sendOnce(event)
            return@execute
        }
        val isStored = try {
            outbox.add(event, credentials()?.deviceId, clock())
            true
        } catch (e: java.io.IOException) {
            listener.onStoreFailed(event, e)
            false
        } catch (e: java.security.GeneralSecurityException) {
            listener.onStoreFailed(event, e)
            false
        } catch (e: RuntimeException) {
            // Keystore가 ProviderException 등 실행 예외로 실패하는 경우
            listener.onStoreFailed(event, e)
            false
        }
        if (!isStored) {
            sendUnstored(event)
            if (isStopped) return@execute
        }
        flushNow()
    }

    /** 보관함에 남은 기록을 보냅니다. 서비스가 다시 켜졌을 때 부릅니다. */
    fun flush() = scheduler.execute { flushNow() }

    /**
     * 다른 요청(설정 받기, #627)이 401 `DEVICE_TOKEN_REVOKED`를 받았을 때 부릅니다. 이벤트 전송이 받은 때와 같은 폐기 처리를 탑니다:
     * 멈추고, 보관함을 비우고, [Listener.onTokenRevoked]를 부릅니다. 이미 멈췄으면 아무것도 하지 않습니다.
     */
    fun revokeToken() = scheduler.execute {
        if (!isStopped) revoke()
    }

    fun shutdown() {
        scheduler.execute { isStopped = true }
        scheduler.shutdown()
    }

    private fun flushNow() {
        if (isStopped) return
        // 등록 정보가 없으면 보낼 수 없습니다. 기록은 보관함에 남기고 다음 확정·재시작 때 다시 봅니다.
        val current = credentials() ?: return
        var hasFailure = false
        for (event in outbox.pending(clock(), current.deviceId)) {
            when (val result = transport.send(current, event.withSentAt(clock()))) {
                is EventSendResult.Accepted -> {
                    outbox.remove(event.eventId)
                    listener.onAccepted(event, result)
                }
                is EventSendResult.Rejected -> {
                    outbox.remove(event.eventId)
                    listener.onRejected(event, result)
                }
                EventSendResult.TokenRevoked -> {
                    revoke()
                    return
                }
                is EventSendResult.RetryLater -> {
                    hasFailure = true
                    if (result.status == null) break
                }
            }
        }
        if (hasFailure) {
            failures++
            scheduleRetry()
        } else {
            failures = 0
        }
    }

    /** 보관함에 쓰지 못한 기록을 한 번 보냅니다. 폐기 응답이면 멈추고, 그 밖의 결과는 알리기만 합니다. */
    private fun sendUnstored(event: PendingEvent) {
        val current = credentials() ?: return
        when (val result = transport.send(current, event.withSentAt(clock()))) {
            is EventSendResult.Accepted -> listener.onAccepted(event, result)
            is EventSendResult.Rejected -> listener.onRejected(event, result)
            EventSendResult.TokenRevoked -> revoke()
            is EventSendResult.RetryLater -> Unit
        }
    }

    private fun scheduleRetry() {
        if (isRetryScheduled) return
        isRetryScheduled = true
        scheduler.schedule(RetryBackoff.delayMs(failures)) {
            isRetryScheduled = false
            flushNow()
        }
    }

    private fun sendOnce(event: PendingEvent) {
        val current = credentials() ?: return
        transport.send(current, event.withSentAt(clock()))
    }

    private fun revoke() {
        isStopped = true
        outbox.clear()
        listener.onTokenRevoked()
    }
}
