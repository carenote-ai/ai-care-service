package cloud.carenoteai.detect.storage

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** 기기 등록으로 받은 값. 기기 토큰은 모든 기기 요청의 `Authorization: Bearer`에 붙입니다. */
data class DeviceCredentials(val serverUrl: String, val deviceId: String, val deviceToken: String) {
    val authorizationHeader: String get() = "Bearer $deviceToken"
}

/**
 * 기기 토큰을 기기 암호화 저장소에 둡니다(이슈 #96 할 일 2번).
 * Android Keystore의 AES-GCM 키(앱 밖으로 꺼낼 수 없음)로 토큰을 암호화해 앱 전용 SharedPreferences에 둡니다.
 * 서버 주소와 기기 ID는 비밀이 아니라 그대로 둡니다. 대상자 이름·주소는 여기에 두지 않습니다.
 */
class DeviceCredentialStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(): DeviceCredentials? {
        val serverUrl = prefs.getString(KEY_SERVER_URL, null) ?: return null
        val deviceId = prefs.getString(KEY_DEVICE_ID, null) ?: return null
        val sealed = prefs.getString(KEY_TOKEN_SEALED, null) ?: return null
        val token = try {
            open(sealed)
        } catch (e: java.security.GeneralSecurityException) {
            // 키가 없어졌거나(앱 데이터 일부 복원 등) 값이 망가짐. 다시 등록해야 합니다.
            return null
        } catch (e: IllegalArgumentException) {
            return null
        }
        return DeviceCredentials(serverUrl, deviceId, token)
    }

    fun save(credentials: DeviceCredentials) {
        val sealed = seal(credentials.deviceToken)
        prefs.edit(commit = true) {
            putString(KEY_SERVER_URL, credentials.serverUrl)
            putString(KEY_DEVICE_ID, credentials.deviceId)
            putString(KEY_TOKEN_SEALED, sealed)
        }
    }

    fun clear() {
        prefs.edit(commit = true) { clear() }
    }

    private fun seal(plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val iv = cipher.iv
        val encrypted = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        return "${Base64.encodeToString(iv, Base64.NO_WRAP)}$SEPARATOR${Base64.encodeToString(encrypted, Base64.NO_WRAP)}"
    }

    private fun open(sealed: String): String {
        val parts = sealed.split(SEPARATOR)
        require(parts.size == PARTS) { "저장한 토큰 형식이 다릅니다." }
        val iv = Base64.decode(parts.first(), Base64.NO_WRAP)
        val encrypted = Base64.decode(parts.last(), Base64.NO_WRAP)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(GCM_TAG_BITS, iv))
        return String(cipher.doFinal(encrypted), Charsets.UTF_8)
    }

    private fun key(): SecretKey {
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

    private companion object {
        const val PREFS_NAME = "device_credentials"
        const val KEY_SERVER_URL = "server_url"
        const val KEY_DEVICE_ID = "device_id"
        const val KEY_TOKEN_SEALED = "device_token_sealed"
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val KEY_ALIAS = "carenote_device_token"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val SEPARATOR = ":"
        const val PARTS = 2 // 숫자 허용: 저장 형식 "iv:암호문"의 조각 수
        const val AES_KEY_BITS = 256 // 숫자 허용: AES 키 길이(비트). 설정값이 아님
        const val GCM_TAG_BITS = 128 // 숫자 허용: GCM 인증 태그 길이(비트). 설정값이 아님
    }
}
