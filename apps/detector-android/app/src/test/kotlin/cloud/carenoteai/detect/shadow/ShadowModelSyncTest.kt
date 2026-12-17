package cloud.carenoteai.detect.shadow

import cloud.carenoteai.detect.api.ShadowModelDownloader
import cloud.carenoteai.detect.api.ShadowModelFetchResult
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.security.MessageDigest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

internal fun sha256Hex(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

/** 이슈 #651 할 일 5번, 명세 03 F-DET-02 "모델 파일": 해시가 다를 때만 받고, 해시가 맞을 때만 바꾸고, 실패하면 이전 모델을 유지합니다. */
class ShadowModelSyncTest {
    private val dir: File = Files.createTempDirectory("shadow-model").toFile()
    private val creds = DeviceCredentials("http://x", "50000000-0000-4000-8000-000000000001", "t")

    // presigned URL은 시험에서도 가짜 주소만 씁니다.
    private val fakeUrl = "https://example.invalid/model"
    private val oldBytes = "old-model".toByteArray()
    private val newBytes = "new-model".toByteArray()
    private val oldSha = sha256Hex(oldBytes)
    private val newSha = sha256Hex(newBytes)

    private var fetchCalls = 0
    private var downloadCalls = 0
    private var reply: ShadowModelFetchResult = ShadowModelFetchResult.Received(fakeUrl, newSha)
    private var served: ByteArray? = newBytes

    private val downloader = ShadowModelDownloader { url, target ->
        downloadCalls++
        assertEquals(fakeUrl, url)
        target.writeBytes(served ?: throw IOException("연결 끊김"))
    }

    private fun sync(store: ShadowModelStore) = ShadowModelSync(store, { fetchCalls++; reply }, downloader)

    /** 이전 모델을 가진 저장소 */
    private fun storeWithOld(): ShadowModelStore {
        val store = ShadowModelStore(dir)
        val temp = store.newTempFile().apply { writeBytes(oldBytes) }
        assertTrue(store.install(temp, oldSha))
        return store
    }

    private fun modelFiles(): List<String> = dir.listFiles().orEmpty().map { it.name }.sorted()

    @Test
    fun `해시가 다르면 URL을 받아 내려받고 해시가 맞으면 바꾼다`() {
        val store = storeWithOld()
        assertEquals(ShadowModelSyncOutcome.INSTALLED, sync(store).sync(newSha, creds))
        assertEquals(newSha, store.currentSha256())
        assertEquals(newSha.take(12), store.version())
        assertArrayEquals(newBytes, store.currentFile()!!.readBytes())
        // 이전 모델과 임시 파일이 남지 않습니다.
        assertEquals(listOf("$newSha.onnx"), modelFiles())
    }

    @Test
    fun `해시가 같으면 URL을 받지도 내려받지도 않는다`() {
        val store = storeWithOld()
        assertEquals(ShadowModelSyncOutcome.UP_TO_DATE, sync(store).sync(oldSha, creds))
        assertEquals(0, fetchCalls)
        assertEquals(0, downloadCalls)
    }

    @Test
    fun `받은 파일의 해시가 맞지 않으면 버리고 이전 모델을 유지한다`() {
        val store = storeWithOld()
        served = "tampered".toByteArray()
        assertEquals(ShadowModelSyncOutcome.FILE_REJECTED, sync(store).sync(newSha, creds))
        assertEquals(oldSha, store.currentSha256())
        assertArrayEquals(oldBytes, store.currentFile()!!.readBytes())
        assertEquals(listOf("$oldSha.onnx"), modelFiles())
    }

    @Test
    fun `API가 준 해시가 설정과 다르면 내려받지 않고 이전 모델을 유지한다`() {
        val store = storeWithOld()
        reply = ShadowModelFetchResult.Received(fakeUrl, sha256Hex("other".toByteArray()))
        assertEquals(ShadowModelSyncOutcome.SHA_MISMATCH, sync(store).sync(newSha, creds))
        assertEquals(0, downloadCalls)
        assertEquals(oldSha, store.currentSha256())
    }

    @Test
    fun `내려받기에 실패하면 이전 모델을 유지하고 반쯤 받은 파일을 지운다`() {
        val store = storeWithOld()
        served = null
        assertEquals(ShadowModelSyncOutcome.FAILED, sync(store).sync(newSha, creds))
        assertEquals(oldSha, store.currentSha256())
        assertEquals(listOf("$oldSha.onnx"), modelFiles())
    }

    @Test
    fun `URL 받기 실패·404면 이전 모델을 유지한다`() {
        val store = storeWithOld()
        reply = ShadowModelFetchResult.Failed(500)
        assertEquals(ShadowModelSyncOutcome.FAILED, sync(store).sync(newSha, creds))
        reply = ShadowModelFetchResult.Failed(null)
        assertEquals(ShadowModelSyncOutcome.FAILED, sync(store).sync(newSha, creds))
        reply = ShadowModelFetchResult.NotAvailable
        assertEquals(ShadowModelSyncOutcome.NOT_AVAILABLE, sync(store).sync(newSha, creds))
        assertEquals(0, downloadCalls)
        assertEquals(oldSha.take(12), store.version())
    }

    @Test
    fun `이전 모델이 없을 때 받기에 실패하면 모델 버전은 null이다`() {
        val store = ShadowModelStore(dir)
        served = null
        assertEquals(ShadowModelSyncOutcome.FAILED, sync(store).sync(newSha, creds))
        assertNull(store.currentSha256())
        assertNull(store.version())
        assertNull(store.currentFile())
        assertTrue(modelFiles().isEmpty())
    }

    @Test
    fun `폐기된 토큰이면 TOKEN_REVOKED를 돌려준다`() {
        val store = storeWithOld()
        reply = ShadowModelFetchResult.TokenRevoked
        assertEquals(ShadowModelSyncOutcome.TOKEN_REVOKED, sync(store).sync(newSha, creds))
    }

    @Test
    fun `설정의 해시가 null이면 가진 모델을 지우고 API를 부르지 않는다`() {
        val store = storeWithOld()
        assertEquals(ShadowModelSyncOutcome.CLEARED, sync(store).sync(null, creds))
        assertNull(store.version())
        assertEquals(0, fetchCalls)
        assertTrue(modelFiles().isEmpty())
    }

    @Test
    fun `다시 켜도 받아 둔 모델을 찾고 반쯤 받은 임시 파일은 지운다`() {
        storeWithOld()
        val leftover = ShadowModelStore(dir).newTempFile().apply { writeBytes(newBytes) }
        assertTrue(leftover.isFile)
        val reopened = ShadowModelStore(dir)
        assertEquals(oldSha, reopened.currentSha256())
        assertEquals(listOf("$oldSha.onnx"), modelFiles())
    }

    @Test
    fun `해시 형식이 아닌 값으로는 설치하지 않는다`() {
        val store = ShadowModelStore(dir)
        val temp = store.newTempFile().apply { writeBytes(newBytes) }
        assertTrue(!store.install(temp, newSha.uppercase()))
        assertNull(store.currentSha256())
        assertTrue(modelFiles().isEmpty())
    }

    @Test
    fun `설정의 해시가 null이고 가진 모델도 없으면 UP_TO_DATE다`() {
        val store = ShadowModelStore(dir)
        assertEquals(ShadowModelSyncOutcome.UP_TO_DATE, sync(store).sync(null, creds))
        assertEquals(0, fetchCalls)
    }

    @Test
    fun `토큰 폐기 뒤에는 내려받던 파일을 설치하지 않고 새로 받지도 않는다`() {
        val store = storeWithOld()
        // 내려받는 동안 감지 서비스가 폐기 처리를 함
        val racing = ShadowModelSync(store, { ShadowModelFetchResult.Received(fakeUrl, newSha) }, { _, target ->
            target.writeBytes(newBytes)
            store.revoke()
        })
        assertEquals(ShadowModelSyncOutcome.FILE_REJECTED, racing.sync(newSha, creds))
        assertNull(store.version())
        assertTrue(modelFiles().isEmpty())
        // 폐기 뒤 다음 맞추기도 받지 않습니다.
        assertEquals(ShadowModelSyncOutcome.FAILED, sync(store).sync(newSha, creds))
        assertEquals(0, downloadCalls)
        assertTrue(modelFiles().isEmpty())
    }
}
