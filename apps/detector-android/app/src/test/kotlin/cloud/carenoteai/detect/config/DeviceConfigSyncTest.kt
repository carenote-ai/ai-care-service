package cloud.carenoteai.detect.config

import cloud.carenoteai.detect.api.ConfigFetchResult
import cloud.carenoteai.detect.api.DeviceConfigApi
import cloud.carenoteai.detect.api.ShadowModelFetchResult
import cloud.carenoteai.detect.outbox.EventScheduler
import cloud.carenoteai.detect.shadow.ShadowModelStore
import cloud.carenoteai.detect.shadow.ShadowModelSync
import cloud.carenoteai.detect.shadow.ShadowModelSyncOutcome
import cloud.carenoteai.detect.shadow.sha256Hex
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.nio.file.Files
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

private class ManualScheduler : EventScheduler {
    val delays = mutableListOf<Long>()
    private val scheduled = ArrayDeque<() -> Unit>()

    override fun execute(task: () -> Unit) = task()

    override fun schedule(delayMs: Long, task: () -> Unit) {
        delays += delayMs
        scheduled.addLast(task)
    }

    fun hasScheduled(): Boolean = scheduled.isNotEmpty()

    fun runNext() = scheduled.removeFirst().invoke()

    override fun shutdown() = Unit
}

class DeviceConfigSyncTest {
    private val storage = MemoryConfigStorage()
    private val repository = DeviceConfigRepository(storage)
    private val scheduler = ManualScheduler()
    private val applied = mutableListOf<String>()
    private var revoked = 0
    private val listener = object : DeviceConfigSync.Listener {
        override fun onSettings(settings: DeviceSettings) {
            applied += settings.configVersion
        }

        override fun onTokenRevoked() {
            revoked++
        }
    }
    private val creds = DeviceCredentials("http://x", "50000000-0000-4000-8000-000000000001", "t")
    private val replies = ArrayDeque<ConfigFetchResult>()
    private val calls = mutableListOf<DeviceCredentials>()

    private fun sync(credentials: DeviceCredentials? = creds) =
        DeviceConfigSync(repository, { calls += it; replies.removeFirst() }, { credentials }, scheduler, listener)

    private fun ok(version: String, pollMin: Int = 60) =
        ConfigFetchResult.Received(responseText(version) { it.setDetection("device.configPollMin", pollMin) })

    @Test
    fun `시작할 때 받아 저장하고 configPollMin분마다 다시 받는다`() {
        replies += ok("aaaaaaaaaaaa", pollMin = 60)
        replies += ok("bbbbbbbbbbbb", pollMin = 30)
        val sync = sync()
        sync.start()
        assertEquals(listOf("aaaaaaaaaaaa"), applied)
        assertEquals(listOf(TimeUnit.MINUTES.toMillis(60)), scheduler.delays)
        scheduler.runNext()
        assertEquals(listOf("aaaaaaaaaaaa", "bbbbbbbbbbbb"), applied)
        assertEquals(TimeUnit.MINUTES.toMillis(30), scheduler.delays.last())
        assertEquals("bbbbbbbbbbbb", repository.current().configVersion)
    }

    @Test
    fun `받기에 실패하면 마지막 설정과 버전을 그대로 쓰고 다음 주기에 다시 받는다`() {
        replies += ok("aaaaaaaaaaaa", pollMin = 60)
        replies += ConfigFetchResult.Failed(null)
        replies += ConfigFetchResult.Failed(503)
        replies += ConfigFetchResult.Received("""{"data":{"configVersion":"zzzzzzzzzzzz"}}""")
        replies += DeviceConfigApi.classify(401, """{"error":{"code":"AUTH_TOKEN_INVALID"}}""")
        sync().start()
        repeat(4) { scheduler.runNext() }
        assertEquals(listOf("aaaaaaaaaaaa"), applied)
        assertEquals("aaaaaaaaaaaa", repository.current().configVersion)
        assertTrue(scheduler.delays.all { it == TimeUnit.MINUTES.toMillis(60) })
        assertEquals(5, scheduler.delays.size)
        assertEquals(0, revoked)
    }

    @Test
    fun `한 번도 받지 못했으면 설정이 없고 재전송과 같은 간격으로 다시 받는다`() {
        repeat(3) { replies += ConfigFetchResult.Failed(null) }
        replies += ok("aaaaaaaaaaaa")
        sync().start()
        repeat(2) {
            assertEquals(null, repository.currentOrNull())
            scheduler.runNext()
        }
        assertEquals(listOf(1_000L, 2_000L, 4_000L), scheduler.delays)
        scheduler.runNext()
        assertEquals(listOf("aaaaaaaaaaaa"), applied)
        assertEquals(TimeUnit.MINUTES.toMillis(60), scheduler.delays.last())
    }

    @Test
    fun `폐기된 토큰 응답이면 멈추고 폐기를 알린다`() {
        replies += ok("aaaaaaaaaaaa")
        replies += DeviceConfigApi.classify(401, """{"error":{"code":"DEVICE_TOKEN_REVOKED"}}""")
        sync().start()
        scheduler.runNext()
        assertEquals(1, revoked)
        assertTrue(!scheduler.hasScheduled())
    }

    @Test
    fun `등록 정보가 없으면 부르지 않는다`() {
        sync(credentials = null).start()
        assertEquals(0, calls.size)
        assertTrue(!scheduler.hasScheduled())
    }

    // ── 섀도 모델 맞추기(이슈 #651) ──
    private val modelBytes = "model".toByteArray()
    private val modelSha = sha256Hex(modelBytes)
    private val shadowOutcomes = mutableListOf<ShadowModelSyncOutcome>()
    private val shadowListener = object : DeviceConfigSync.Listener {
        override fun onSettings(settings: DeviceSettings) = listener.onSettings(settings)

        override fun onTokenRevoked() = listener.onTokenRevoked()

        override fun onShadowModel(outcome: ShadowModelSyncOutcome) {
            shadowOutcomes += outcome
        }
    }

    private fun withModel(version: String, sha: String?) =
        ConfigFetchResult.Received(responseText(version) { it.getJSONObject("detection").getJSONObject("shadow").put("modelSha256", sha ?: JSONObject.NULL) })

    private fun syncWithShadow(store: ShadowModelStore, reply: () -> ShadowModelFetchResult) =
        DeviceConfigSync(
            repository, { calls += it; replies.removeFirst() }, { creds }, scheduler, shadowListener,
            ShadowModelSync(store, { reply() }, { _, target -> target.writeBytes(modelBytes) }),
        )

    @Test
    fun `새 설정의 모델 해시가 다르면 설정을 먼저 적용한 뒤 모델을 받는다`() {
        val store = ShadowModelStore(Files.createTempDirectory("sync-shadow").toFile())
        replies += withModel("aaaaaaaaaaaa", modelSha)
        replies += withModel("aaaaaaaaaaaa", modelSha)
        var fetches = 0
        val sync = syncWithShadow(store) { fetches++; ShadowModelFetchResult.Received("https://example.invalid/m", modelSha) }
        sync.start()
        assertEquals(listOf("aaaaaaaaaaaa"), applied)
        assertEquals(modelSha.take(12), store.version())
        scheduler.runNext()
        // 해시가 같으면 다시 받지 않습니다.
        assertEquals(1, fetches)
        assertEquals(
            listOf(ShadowModelSyncOutcome.INSTALLED, ShadowModelSyncOutcome.UP_TO_DATE),
            shadowOutcomes,
        )
    }

    @Test
    fun `모델 받기가 실패해도 설정은 적용되고 다음 주기도 그대로다`() {
        val store = ShadowModelStore(Files.createTempDirectory("sync-shadow").toFile())
        replies += withModel("aaaaaaaaaaaa", modelSha)
        syncWithShadow(store) { throw IllegalStateException("예상 밖 오류") }.start()
        assertEquals(listOf("aaaaaaaaaaaa"), applied)
        assertEquals(listOf(TimeUnit.MINUTES.toMillis(60)), scheduler.delays)
        assertEquals(listOf(ShadowModelSyncOutcome.FAILED), shadowOutcomes)
        assertEquals(null, store.version())
    }

    @Test
    fun `모델 받기 API가 폐기된 토큰이라 답하면 멈추고 폐기를 알린다`() {
        val store = ShadowModelStore(Files.createTempDirectory("sync-shadow").toFile())
        replies += withModel("aaaaaaaaaaaa", modelSha)
        syncWithShadow(store) { ShadowModelFetchResult.TokenRevoked }.start()
        assertEquals(1, revoked)
        assertTrue(!scheduler.hasScheduled())
    }

    @Test
    fun `응답을 받은 때의 기기 시각을 함께 저장해 서버 시각과의 차이를 센다`() {
        // 시험 응답의 meta.serverTime은 2026-12-15T09:00:00+09:00(= 00:00:00Z). 기기 시계는 2분 앞섬
        val receivedAt = java.time.Instant.parse("2026-12-15T00:02:00Z").toEpochMilli()
        replies += ok("aaaaaaaaaaaa")
        DeviceConfigSync(repository, { replies.removeFirst() }, { creds }, scheduler, listener, clock = { receivedAt }).start()
        val stored = DeviceConfigRepository(storage).current()
        assertEquals(receivedAt, stored.receivedAtEpochMs)
        assertEquals(-TimeUnit.MINUTES.toMillis(2), stored.timeContext!!.clockOffsetMs)

        replies += ok("bbbbbbbbbbbb")
        val outcome = DeviceConfigSync.syncOnce(repository, { replies.removeFirst() }, creds) { receivedAt + 1 }
        assertEquals(receivedAt + 1, (outcome as ConfigSyncOutcome.Updated).settings.receivedAtEpochMs)
    }
}
