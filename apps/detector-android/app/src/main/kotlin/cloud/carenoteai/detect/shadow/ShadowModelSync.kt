package cloud.carenoteai.detect.shadow

import cloud.carenoteai.detect.api.ShadowModelDownloader
import cloud.carenoteai.detect.api.ShadowModelFetchResult
import cloud.carenoteai.detect.api.ShadowModelTransport
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.io.IOException

/** 모델을 한 번 맞춰 본 결과. 로그에는 이 이름만 남깁니다(URL·버킷 이름 없음). */
enum class ShadowModelSyncOutcome {
    /** 가진 모델이 설정의 해시와 같음(둘 다 없음 포함). API를 부르지 않음 */
    UP_TO_DATE,

    /** 새 모델을 받아 해시를 확인하고 바꿈 */
    INSTALLED,

    /** 설정의 해시가 `null`이라 가진 모델을 지움 */
    CLEARED,

    /** 404: 서버에 모델이 없거나 URL을 만들 수 없음. 가진 모델을 계속 씀 */
    NOT_AVAILABLE,

    /** API가 준 해시가 설정의 해시와 다름. 내려받지 않고 가진 모델을 계속 씀 */
    SHA_MISMATCH,

    /** 받은 파일의 해시가 다름. 파일을 버리고 가진 모델을 계속 씀 */
    FILE_REJECTED,

    /** URL 받기·내려받기 실패. 가진 모델을 계속 씀 */
    FAILED,

    /** 401 `DEVICE_TOKEN_REVOKED` */
    TOKEN_REVOKED,
}

/**
 * 감지 설정의 섀도 모델 해시(`detection.shadow.modelSha256`)에 맞춰 모델 파일을 받습니다(명세 03 F-DET-02 "모델 파일", 06장 3-9, 이슈 #651).
 * - 가진 모델의 SHA-256이 설정과 같으면 아무것도 하지 않습니다(URL도 받지 않음).
 * - 다르면 API로 presigned URL을 받고, 응답의 `sha256`이 설정과 같을 때만 내려받습니다. 받은 파일의 해시도 같을 때만 바꿉니다([ShadowModelStore.install]).
 * - 어디서 실패하든 가진 모델을 그대로 씁니다. 다시 받기는 다음 설정 받기(`device.config_poll_min`) 때 합니다.
 * - 설정의 해시가 `null`이면 가진 모델을 지웁니다(서버가 "쓸 모델 없음"을 알린 것). 이 동작은 명세에 없어 PR 본문 "확인이 필요한 점"에 적습니다.
 * - 설정 받기 실행기 스레드에서 불립니다. 판정(카메라) 스레드를 막지 않습니다.
 */
class ShadowModelSync(
    private val store: ShadowModelStore,
    private val transport: ShadowModelTransport,
    private val downloader: ShadowModelDownloader,
) {
    fun sync(targetSha256: String?, credentials: DeviceCredentials): ShadowModelSyncOutcome {
        if (targetSha256 == null) {
            // 지울 모델이 없으면 맞춰 볼 것이 없습니다(운영 처음 값이 `null`이라 설정을 받을 때마다 로그가 남지 않게).
            if (store.currentSha256() == null) return ShadowModelSyncOutcome.UP_TO_DATE
            store.clear()
            return ShadowModelSyncOutcome.CLEARED
        }
        if (store.currentSha256() == targetSha256) return ShadowModelSyncOutcome.UP_TO_DATE
        return when (val result = transport.fetch(credentials)) {
            is ShadowModelFetchResult.Received -> if (result.sha256 != targetSha256) {
                ShadowModelSyncOutcome.SHA_MISMATCH
            } else {
                downloadAndInstall(result.url, targetSha256)
            }
            ShadowModelFetchResult.NotAvailable -> ShadowModelSyncOutcome.NOT_AVAILABLE
            ShadowModelFetchResult.TokenRevoked -> ShadowModelSyncOutcome.TOKEN_REVOKED
            is ShadowModelFetchResult.Failed -> ShadowModelSyncOutcome.FAILED
        }
    }

    private fun downloadAndInstall(url: String, sha256: String): ShadowModelSyncOutcome {
        val temp = try {
            store.newTempFile()
        } catch (e: IOException) {
            return ShadowModelSyncOutcome.FAILED
        }
        try {
            downloader.download(url, temp)
        } catch (e: Exception) {
            // 받기 실패(IOException 등)로 설정 받기 스레드가 멈추지 않게 모두 잡습니다. 반쯤 받은 파일은 지웁니다.
            temp.delete()
            return ShadowModelSyncOutcome.FAILED
        }
        return if (store.install(temp, sha256)) ShadowModelSyncOutcome.INSTALLED else ShadowModelSyncOutcome.FILE_REJECTED
    }
}
