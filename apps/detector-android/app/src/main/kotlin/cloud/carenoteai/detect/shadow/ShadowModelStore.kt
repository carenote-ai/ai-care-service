package cloud.carenoteai.detect.shadow

import java.io.File
import java.io.IOException
import java.security.MessageDigest

/**
 * 원격으로 받은 섀도 낙상 모델 파일을 두는 곳(명세 03 F-DET-02 "모델 파일", 이슈 #651 할 일 5번).
 * - 앱 전용 폴더(`noBackupFilesDir/shadow-model`)에 `<sha256>.onnx` 파일 하나만 둡니다. 파일 이름이 곧 그 모델의 SHA-256입니다.
 * - 새 모델은 같은 폴더의 임시 파일([newTempFile])에 받은 뒤, 해시가 맞을 때만 이름을 바꿔 한 번에 교체합니다([install]).
 *   교체 전에는 이전 모델 파일을 그대로 두므로, 받기·확인에 실패해도 이전 모델을 계속 씁니다.
 * - 모델 파일은 APK와 저장소에 넣지 않습니다. 파일 경로·내용은 로그에 남기지 않습니다.
 */
class ShadowModelStore(private val dir: File) : ShadowModelSource {
    /** 지금 쓰는 모델의 SHA-256(소문자 hex 64자). 없으면 `null`. 판정 스레드가 읽으므로 파일을 다시 보지 않고 이 값을 씁니다. */
    @Volatile
    private var current: String? = scan()

    /** 기기 토큰이 폐기되어 닫힘. 닫힌 뒤에는 새 모델을 두지 않습니다([revoke]). */
    private var isRevoked = false

    /** 지금 쓰는 모델 파일의 SHA-256. 없으면 `null` */
    override fun currentSha256(): String? = current

    /** 이벤트에 싣는 모델 버전: SHA-256의 앞 12자(명세 03 F-DET-02). 모델이 없으면 `null` */
    fun version(): String? = current?.take(VERSION_LENGTH)

    /** 지금 쓰는 모델 파일. 없으면 `null`. 추론(#596)이 엽니다. */
    override fun currentFile(): File? = current?.let { File(dir, it + MODEL_SUFFIX) }?.takeIf { it.isFile }

    /** 내려받을 임시 파일. 같은 폴더에 만들어야 [install]의 이름 바꾸기가 한 번에 됩니다. */
    @Synchronized
    fun newTempFile(): File {
        if (isRevoked) throw IOException("기기 토큰이 폐기되어 모델을 받지 않습니다.")
        dir.mkdirs()
        return File.createTempFile(TEMP_PREFIX, TEMP_SUFFIX, dir)
    }

    /**
     * [temp]의 SHA-256이 [sha256]과 같을 때만 `<sha256>.onnx`로 이름을 바꿔 지금 모델로 삼고, 다른 모델 파일을 지웁니다.
     * 해시가 다르거나 바꾸기에 실패하면 [temp]를 지우고 거짓을 돌려줍니다. 이때 이전 모델은 그대로입니다.
     * [revoke] 뒤에는 늘 거짓입니다(폐기 중 내려받기가 끝나도 모델을 다시 두지 않음).
     */
    @Synchronized
    fun install(temp: File, sha256: String): Boolean {
        try {
            if (isRevoked || !SHA256.matches(sha256) || sha256Of(temp) != sha256) return false
            val target = File(dir, sha256 + MODEL_SUFFIX)
            if (!temp.renameTo(target)) return false
            current = sha256
            dir.listFiles()?.filter { it != target }?.forEach { it.delete() }
            return true
        } catch (e: IOException) {
            return false
        } finally {
            if (temp.exists()) temp.delete()
        }
    }

    /**
     * 기기 토큰이 폐기되면 모델을 지우고 닫습니다. 설정 받기 스레드가 그때 내려받던 파일은 [install]이 버립니다.
     * 다시 등록하면 감지 서비스가 새로 켜지며 새 저장소를 만듭니다.
     */
    @Synchronized
    fun revoke() {
        isRevoked = true
        clear()
    }

    /** 감지 설정의 모델 해시가 `null`이 되면 모델을 지웁니다. */
    @Synchronized
    fun clear() {
        current = null
        dir.listFiles()?.forEach { it.delete() }
    }

    /** 다시 켤 때 폴더에 남은 모델을 찾습니다. 반쯤 받은 임시 파일은 지웁니다. */
    private fun scan(): String? {
        val files = dir.listFiles().orEmpty()
        files.filter { it.name.startsWith(TEMP_PREFIX) }.forEach { it.delete() }
        return files.map { it.name }
            .filter { it.endsWith(MODEL_SUFFIX) }
            .map { it.removeSuffix(MODEL_SUFFIX) }
            .singleOrNull { SHA256.matches(it) }
    }

    companion object {
        /** contracts `ShadowModelSha256`: 16진수 소문자 64자 */
        val SHA256 = Regex("^[0-9a-f]{64}$")
        private const val VERSION_LENGTH = 12 // 숫자 허용: 모델 버전은 SHA-256 앞 12자(명세 03 F-DET-02, 설정값 아님)
        private const val MODEL_SUFFIX = ".onnx"
        private const val TEMP_PREFIX = "download-"
        private const val TEMP_SUFFIX = ".tmp"
        private const val BUFFER_BYTES = 8192 // 숫자 허용: 파일 읽기 버퍼 크기(설정값 아님)

        fun sha256Of(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buffer = ByteArray(BUFFER_BYTES)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    digest.update(buffer, 0, read)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }
    }
}
