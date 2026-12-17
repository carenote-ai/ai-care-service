package cloud.carenoteai.detect.outbox

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.nio.ByteBuffer
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** 보관함 기록을 암호화합니다. 기기에서는 [KeystoreSealer], 시험에서는 메모리 키를 씁니다. */
interface Sealer {
    fun seal(plain: ByteArray): ByteArray

    /** 키가 바뀌었거나 값이 망가지면 [java.security.GeneralSecurityException]을 던집니다. */
    fun open(sealed: ByteArray): ByteArray
}

/** AES-GCM. 저장 형식은 `IV 길이(1바이트) + IV + 암호문(인증 태그 포함)`입니다. [keyProvider]가 키를 줍니다. */
open class AesGcmSealer(private val keyProvider: () -> SecretKey) : Sealer {
    override fun seal(plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, keyProvider())
        val iv = cipher.iv
        val encrypted = cipher.doFinal(plain)
        return ByteBuffer.allocate(1 + iv.size + encrypted.size).put(iv.size.toByte()).put(iv).put(encrypted).array()
    }

    override fun open(sealed: ByteArray): ByteArray {
        if (sealed.isEmpty()) throw javax.crypto.AEADBadTagException("빈 기록")
        val ivSize = sealed[0].toInt()
        if (ivSize <= 0 || sealed.size <= 1 + ivSize) throw javax.crypto.AEADBadTagException("기록 형식이 다릅니다.")
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, keyProvider(), GCMParameterSpec(GCM_TAG_BITS, sealed, 1, ivSize))
        return cipher.doFinal(sealed, 1 + ivSize, sealed.size - 1 - ivSize)
    }

}

private const val TRANSFORMATION = "AES/GCM/NoPadding"
private const val GCM_TAG_BITS = 128 // 숫자 허용: GCM 인증 태그 길이(비트). 설정값이 아님
private const val AES_KEY_BITS = 256 // 숫자 허용: AES 키 길이(비트). 설정값이 아님

/**
 * Android Keystore의 AES 키(앱 밖으로 꺼낼 수 없음)로 보관함을 암호화합니다(F-DET-03 6번 "기기에 암호화해 저장").
 * 기기 토큰 키([cloud.carenoteai.detect.storage.DeviceCredentialStore])와 다른 별칭을 씁니다.
 */
class KeystoreSealer : AesGcmSealer({ keystoreKey() }) {
    private companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val KEY_ALIAS = "carenote_event_outbox"

        fun keystoreKey(): SecretKey {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            generator.init(
                KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(AES_KEY_BITS)
                    .build(),
            )
            return generator.generateKey()
        }
    }
}
