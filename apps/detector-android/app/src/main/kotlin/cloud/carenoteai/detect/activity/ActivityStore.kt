package cloud.carenoteai.detect.activity

import cloud.carenoteai.detect.outbox.Sealer
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * 모으는 중인 1시간 묶음을 암호화해 파일 하나에 둡니다. 서비스가 다시 켜져도 그 시각의 앞부분을 잃지 않게 합니다.
 * 다른 등록(기기 ID가 다름)의 것과 열지 못하는 파일은 지웁니다. 한 스레드([ActivityRecorder]의 실행기)에서만 부릅니다.
 */
class ActivityStore(private val file: File, private val sealer: Sealer) {
    fun save(hour: ActivityHour, deviceId: String) {
        val minutes = JSONArray()
        hour.minutes.forEach {
            minutes.put(JSONArray().put(it.standingMs).put(it.sittingMs).put(it.lyingMs).put(it.absentMs).put(it.movedSeconds))
        }
        val text = JSONObject()
            .put("deviceId", deviceId)
            .put("hourStartEpochMs", hour.hourStartEpochMs)
            .put("cancelledFallCandidates", hour.cancelledFallCandidates)
            .put("minutes", minutes)
            .toString()
        file.parentFile?.mkdirs()
        val temp = File(file.path + TEMP_SUFFIX)
        temp.writeBytes(sealer.seal(text.toByteArray(Charsets.UTF_8)))
        if (!temp.renameTo(file)) {
            temp.delete()
            throw IOException("활동 요약을 쓰지 못했습니다.")
        }
    }

    fun load(deviceId: String): ActivityHour? {
        if (!file.isFile) return null
        return try {
            val root = JSONObject(String(sealer.open(file.readBytes()), Charsets.UTF_8))
            if (root.getString("deviceId") != deviceId) {
                clear()
                return null
            }
            val minutes = root.getJSONArray("minutes")
            ActivityHour(
                hourStartEpochMs = root.getLong("hourStartEpochMs"),
                minutes = (0 until minutes.length()).map { index ->
                    val values = minutes.getJSONArray(index)
                    var at = 0
                    ActivityMinute(
                        standingMs = values.getLong(at++),
                        sittingMs = values.getLong(at++),
                        lyingMs = values.getLong(at++),
                        absentMs = values.getLong(at++),
                        movedSeconds = values.getLong(at),
                    )
                },
                cancelledFallCandidates = root.getInt("cancelledFallCandidates"),
            )
        } catch (e: GeneralSecurityException) {
            clear()
            null
        } catch (e: JSONException) {
            clear()
            null
        } catch (e: IOException) {
            null
        }
    }

    fun clear() {
        file.delete()
    }

    private companion object {
        const val TEMP_SUFFIX = ".tmp"
    }
}
