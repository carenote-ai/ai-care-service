package cloud.carenoteai.detect.config

import cloud.carenoteai.detect.api.ConfigFetchResult
import cloud.carenoteai.detect.api.DeviceConfigTransport
import cloud.carenoteai.detect.outbox.EventScheduler
import cloud.carenoteai.detect.outbox.RetryBackoff
import cloud.carenoteai.detect.shadow.ShadowModelSync
import cloud.carenoteai.detect.shadow.ShadowModelSyncOutcome
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.util.concurrent.TimeUnit

/** 설정을 한 번 받아 본 결과 */
sealed interface ConfigSyncOutcome {
    /** 새로 받아 저장함(버전이 같을 수도 있음) */
    data class Updated(val settings: DeviceSettings) : ConfigSyncOutcome

    /** 받지 못했거나 형식이 틀려 버림. [last]는 그대로 쓰는 마지막 설정이고, 한 번도 받지 못했으면 `null` */
    data class Kept(val last: DeviceSettings?) : ConfigSyncOutcome

    /** 401 `DEVICE_TOKEN_REVOKED` */
    data object TokenRevoked : ConfigSyncOutcome

    /** 등록 정보가 없어 부르지 못함 */
    data object NotRegistered : ConfigSyncOutcome
}

/**
 * 감지 설정을 받습니다(02 F-DEV-06 1번, 이슈 #627 할 일 3·6번).
 * - [syncOnce]: 한 번 받아 저장합니다. 설치 확인(`DT-030`)이 바로 부릅니다.
 * - [start]: 감지 서비스가 켜질 때 바로 한 번 받고, 그 뒤 마지막 설정의 `configPollMin`분마다 다시 받습니다.
 *   받기에 실패하면 마지막 설정을 그대로 쓰고 다음 주기에 다시 받습니다.
 *   설정을 한 번도 받지 못했으면 감지 이벤트 재전송과 같은 간격([RetryBackoff], 1초 → 2초 → … 60초)으로 다시 받습니다.
 *   이 간격은 명세에 없어(`미정`) 재전송 간격을 임시로 함께 씁니다(PR 본문 "확인이 필요한 점").
 * - 401 `DEVICE_TOKEN_REVOKED`면 멈추고 [Listener.onTokenRevoked]를 부릅니다. 감지 중지·보관함 비우기·설정 지우기는 부른 쪽이 합니다.
 * - 새 설정을 받아 [Listener.onSettings]를 부른 뒤, 같은 실행기 스레드에서 섀도 모델을 설정의 해시에 맞춥니다([shadowModel], 이슈 #651).
 *   판정은 이미 새 설정으로 바뀐 뒤이고, 모델 받기가 실패해도 설정·판정·다음 받기 주기는 그대로입니다.
 */
class DeviceConfigSync(
    private val repository: DeviceConfigRepository,
    private val transport: DeviceConfigTransport,
    private val credentials: () -> DeviceCredentials?,
    private val scheduler: EventScheduler,
    private val listener: Listener,
    private val shadowModel: ShadowModelSync? = null,
    /** 응답을 받은 때의 기기 시각(1970년부터의 밀리초). 서버 시각과의 차이를 셉니다(이슈 #629). */
    private val clock: () -> Long = System::currentTimeMillis,
) {
    interface Listener {
        /** 새 설정을 받아 저장함. 이전과 같은 버전일 수 있습니다. 실행기 스레드에서 불립니다. */
        fun onSettings(settings: DeviceSettings)

        fun onTokenRevoked()

        /** 섀도 모델을 맞춰 본 결과. 실행기 스레드에서 불립니다. */
        fun onShadowModel(outcome: ShadowModelSyncOutcome) = Unit
    }

    private var failures = 0
    private var isStopped = false

    fun start() = scheduler.execute { pollNow() }

    fun shutdown() {
        scheduler.execute { isStopped = true }
        scheduler.shutdown()
    }

    private fun pollNow() {
        if (isStopped) return
        when (val outcome = syncOnce(repository, transport, credentials(), clock)) {
            is ConfigSyncOutcome.Updated -> {
                failures = 0
                listener.onSettings(outcome.settings)
                if (syncShadowModel(outcome.settings) == ShadowModelSyncOutcome.TOKEN_REVOKED) {
                    isStopped = true
                    listener.onTokenRevoked()
                    return
                }
                scheduleNext(outcome.settings)
            }
            is ConfigSyncOutcome.Kept -> {
                failures++
                scheduleNext(outcome.last)
            }
            ConfigSyncOutcome.TokenRevoked -> {
                isStopped = true
                listener.onTokenRevoked()
            }
            // 등록 정보가 없으면 받을 수 없습니다. 다시 등록하면 감지 서비스가 새로 켜지며 다시 시작합니다.
            ConfigSyncOutcome.NotRegistered -> Unit
        }
    }

    /** 모델 받기는 판정과 상관없는 기록용이므로, 어떤 실패도 설정 받기 주기를 멈추지 않게 합니다. */
    private fun syncShadowModel(settings: DeviceSettings): ShadowModelSyncOutcome? {
        val sync = shadowModel ?: return null
        val creds = credentials() ?: return null
        val outcome = try {
            sync.sync(settings.shadowModelSha256, creds)
        } catch (e: RuntimeException) {
            ShadowModelSyncOutcome.FAILED
        }
        listener.onShadowModel(outcome)
        return outcome
    }

    private fun scheduleNext(last: DeviceSettings?) {
        val delayMs = if (last != null) TimeUnit.MINUTES.toMillis(last.device.configPollMin.toLong()) else RetryBackoff.delayMs(failures)
        scheduler.schedule(delayMs) { pollNow() }
    }

    companion object {
        /**
         * 한 번 받아 저장합니다. 네트워크를 쓰므로 화면 스레드에서 부르지 않습니다.
         * 응답이 오면 바로 [clock]으로 기기 시각을 재어 함께 저장합니다. 응답의 `meta.serverTime`과의 차이가 취침 시간대 판정의 시계 보정입니다(02 F-DEV-04).
         */
        fun syncOnce(
            repository: DeviceConfigRepository,
            transport: DeviceConfigTransport,
            credentials: DeviceCredentials?,
            clock: () -> Long = System::currentTimeMillis,
        ): ConfigSyncOutcome {
            if (credentials == null) return ConfigSyncOutcome.NotRegistered
            return when (val result = transport.fetch(credentials)) {
                is ConfigFetchResult.Received -> try {
                    ConfigSyncOutcome.Updated(repository.accept(result.body, clock()))
                } catch (e: InvalidDeviceConfigException) {
                    ConfigSyncOutcome.Kept(repository.currentOrNull())
                }
                ConfigFetchResult.TokenRevoked -> ConfigSyncOutcome.TokenRevoked
                is ConfigFetchResult.Failed -> ConfigSyncOutcome.Kept(repository.currentOrNull())
            }
        }
    }
}
