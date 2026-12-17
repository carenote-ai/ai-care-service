package cloud.carenoteai.detect.config

import android.content.Context
import java.io.File
import java.io.IOException
import org.json.JSONException
import org.json.JSONObject

/** 받은 설정 응답을 두는 곳. 기기에서는 앱 전용 파일([FileConfigStorage]), 시험에서는 메모리를 씁니다. */
interface ConfigStorage {
    fun read(): String?

    fun write(text: String)

    fun clear()
}

/**
 * 앱 전용 폴더(`noBackupFilesDir`, 백업에서 빠짐)의 파일 하나. 임시 파일에 쓴 뒤 바꿔 넣어 반쯤 쓴 파일이 남지 않게 합니다.
 * 설치 확인(`DT-030`)과 감지 서비스가 각자 이 객체를 만들어도 겹치지 않게, 쓸 때마다 고유한 임시 파일을 씁니다.
 */
class FileConfigStorage(private val file: File) : ConfigStorage {
    @Synchronized
    override fun read(): String? = try {
        if (file.isFile) file.readText(Charsets.UTF_8) else null
    } catch (e: IOException) {
        null
    }

    @Synchronized
    override fun write(text: String) {
        val dir = file.absoluteFile.parentFile
        dir?.mkdirs()
        val temp = File.createTempFile(file.name, TEMP_SUFFIX, dir)
        try {
            temp.writeText(text, Charsets.UTF_8)
        } catch (e: IOException) {
            temp.delete()
            throw e
        }
        if (!temp.renameTo(file)) {
            temp.delete()
            throw IOException("설정 파일을 바꿔 넣지 못했습니다.")
        }
    }

    @Synchronized
    override fun clear() {
        file.delete()
    }

    private companion object {
        const val TEMP_SUFFIX = ".tmp"
    }
}

/**
 * 서버에서 받은 감지 설정을 저장하고 돌려줍니다(02 F-DEV-06, 이슈 #627).
 * - 앱에는 기본값이 없습니다. 설정을 한 번도 받지 못했으면 [current]가 [InvalidDeviceConfigException]을 던지고, 부르는 쪽은 감지를 시작하지 않습니다(F-DEV-06 3번).
 * - 새 응답은 다 읽힌 뒤에만 저장합니다([accept]). 형식이 틀린 응답은 버리고 마지막 설정을 그대로 둡니다.
 * - 다시 켜도 저장한 마지막 설정으로 시작합니다.
 * - 응답을 받은 때의 기기 시각을 응답과 함께 둡니다(`{"receivedAtEpochMs": …, "response": "<응답 본문>"}`, 이슈 #629).
 *   다시 켜도 같은 응답의 서버 시각 차이로 취침 시간대를 판정하기 위해서입니다. 이 형식 전에 저장한 파일(응답 본문만)은 받은 시각을 모르는 것으로 읽습니다.
 */
class DeviceConfigRepository(private val storage: ConfigStorage) {
    constructor(context: Context) : this(FileConfigStorage(File(context.applicationContext.noBackupFilesDir, FILE_NAME)))

    /** 저장한 마지막 설정. 받은 적이 없거나 저장한 글을 읽지 못하면 `null` */
    fun currentOrNull(): DeviceSettings? {
        val stored = storage.read() ?: return null
        return try {
            val (text, receivedAt) = unwrap(stored)
            DeviceSettings.parse(text, receivedAt)
        } catch (e: InvalidDeviceConfigException) {
            null
        }
    }

    /** 저장한 마지막 설정. 없으면 [InvalidDeviceConfigException] */
    fun current(): DeviceSettings = currentOrNull() ?: throw InvalidDeviceConfigException("감지 설정을 한 번도 받지 못했습니다.")

    /**
     * 받은 응답 본문을 읽어 저장하고 돌려줍니다. 읽지 못하면 [InvalidDeviceConfigException]이고 저장한 설정은 그대로입니다.
     * [receivedAtEpochMs]는 응답을 받은 때의 기기 시각입니다. 모르면 `null`이고, 그 설정으로는 시간대 가점을 더하지 않습니다.
     */
    @Synchronized
    fun accept(responseText: String, receivedAtEpochMs: Long? = null): DeviceSettings {
        val settings = DeviceSettings.parse(responseText, receivedAtEpochMs)
        try {
            storage.write(wrap(settings))
        } catch (e: IOException) {
            throw InvalidDeviceConfigException("받은 설정을 저장하지 못했습니다.", e)
        }
        return settings
    }

    /** 기기 토큰이 폐기되면 받아 둔 설정도 지웁니다(이슈 #627 할 일 7번). */
    fun clear() = storage.clear()

    private companion object {
        const val FILE_NAME = "device-config.json"
        const val FIELD_RECEIVED_AT = "receivedAtEpochMs"
        const val FIELD_RESPONSE = "response"

        fun wrap(settings: DeviceSettings): String {
            val receivedAt = settings.receivedAtEpochMs ?: return settings.text
            return JSONObject().put(FIELD_RECEIVED_AT, receivedAt).put(FIELD_RESPONSE, settings.text).toString()
        }

        /** 저장한 글에서 응답 본문과 받은 시각을 꺼냅니다. 응답 본문만 있으면(이전 형식, 받은 시각을 모름) 받은 시각은 `null`입니다. */
        fun unwrap(stored: String): Pair<String, Long?> {
            val root = try {
                JSONObject(stored)
            } catch (e: JSONException) {
                return stored to null
            }
            val response = root.opt(FIELD_RESPONSE) as? String ?: return stored to null
            val receivedAt = (root.opt(FIELD_RECEIVED_AT) as? Number)?.toLong()
            return response to receivedAt
        }
    }
}
