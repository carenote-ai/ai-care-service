package cloud.carenoteai.detect.outbox

import cloud.carenoteai.detect.api.DeviceEventType
import cloud.carenoteai.detect.api.PendingEvent
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import org.json.JSONException
import org.json.JSONObject

/**
 * 보내지 못한 낙상·누움 기록의 보관함(03 F-DET-03 6번, 이슈 #112 할 일 3번). 활동 요약은 다른 폴더·상한의 보관함을 씁니다(F-DET-06 4번).
 * - 기록 하나를 파일 하나로 두고 [Sealer]로 암호화합니다. 파일 이름은 `eventId`라 같은 이벤트를 두 번 쌓지 않습니다.
 * - 상한은 최근 [OutboxPolicy.MAX_AGE_MS] 또는 [maxEvents]건입니다. 넘으면 오래된 것부터 지웁니다.
 * - 쌓는 종류는 [DeviceEventType.isRetained]인 것뿐입니다. heartbeat는 받지 않습니다.
 * - 열지 못하는 파일(키가 바뀜, 망가짐)은 다시 보낼 수 없으므로 지웁니다.
 * - 기록마다 쌓을 때의 기기 ID를 둡니다. 다시 등록해 기기 ID가 바뀌면(다른 대상자일 수 있음) 이전 등록의 기록은 보내지 않고 지웁니다.
 * 한 스레드([EventSender]의 실행기)에서만 부릅니다.
 */
class EventOutbox(private val dir: File, private val sealer: Sealer, private val maxEvents: Int = OutboxPolicy.MAX_EVENTS) {
    /** 쌓고 상한을 맞춥니다. [deviceId]는 쌓을 때의 등록입니다(등록 정보가 없으면 `null`). 상한 때문에 지운 기록 수를 돌려줍니다. */
    fun add(event: PendingEvent, deviceId: String?, nowEpochMs: Long): Int {
        require(event.type.isRetained) { "보관함에 쌓지 않는 종류입니다: ${event.type}" }
        dir.mkdirs()
        val target = fileOf(event.eventId)
        val temp = File(dir, event.eventId + TEMP_SUFFIX)
        temp.writeBytes(sealer.seal(encode(event, deviceId).toByteArray(Charsets.UTF_8)))
        if (!temp.renameTo(target)) {
            temp.delete()
            throw IOException("보관함에 쓰지 못했습니다.")
        }
        val before = readAll().size
        return before - prune(nowEpochMs, currentDeviceId = null).size
    }

    /** [deviceId] 등록으로 보낼 기록, 오래된 것부터. 상한을 넘은 기록과 다른 등록(또는 등록 없이 쌓인) 기록은 지운 뒤 돌려줍니다. */
    fun pending(nowEpochMs: Long, deviceId: String): List<PendingEvent> = prune(nowEpochMs, deviceId)

    fun remove(eventId: String) {
        fileOf(eventId).delete()
    }

    fun clear() {
        dir.listFiles()?.forEach { it.delete() }
    }

    fun count(): Int = dir.listFiles { file -> file.name.endsWith(SUFFIX) }?.size ?: 0

    /** [currentDeviceId]가 `null`이면 등록은 보지 않고 상한만 맞춥니다. */
    private fun prune(nowEpochMs: Long, currentDeviceId: String?): List<PendingEvent> {
        val all = readAll().sortedWith(compareBy<Stored> { it.event.createdAtEpochMs }.thenBy { it.event.eventId })
        val fresh = all.filter { nowEpochMs - it.event.createdAtEpochMs <= OutboxPolicy.MAX_AGE_MS }
            .filter { currentDeviceId == null || it.deviceId == currentDeviceId }
        val kept = fresh.takeLast(maxEvents)
        val keptIds = kept.mapTo(HashSet()) { it.event.eventId }
        all.filterNot { it.event.eventId in keptIds }.forEach { remove(it.event.eventId) }
        return kept.map { it.event }
    }

    private data class Stored(val event: PendingEvent, val deviceId: String?)

    private fun readAll(): List<Stored> {
        val files = dir.listFiles { file -> file.name.endsWith(SUFFIX) } ?: return emptyList()
        return files.mapNotNull { file ->
            try {
                decode(String(sealer.open(file.readBytes()), Charsets.UTF_8))
            } catch (e: GeneralSecurityException) {
                file.delete()
                null
            } catch (e: JSONException) {
                file.delete()
                null
            } catch (e: IllegalArgumentException) {
                file.delete()
                null
            } catch (e: IOException) {
                null
            }
        }
    }

    private fun fileOf(eventId: String): File {
        require(EVENT_ID.matches(eventId)) { "이벤트 ID 형식이 다릅니다." }
        return File(dir, eventId + SUFFIX)
    }

    private fun encode(event: PendingEvent, deviceId: String?): String = JSONObject()
        .put("eventId", event.eventId)
        .put("deviceId", deviceId ?: JSONObject.NULL)
        .put("type", event.type.name)
        .put("createdAtEpochMs", event.createdAtEpochMs)
        .put("body", event.body)
        .toString()

    private fun decode(text: String): Stored {
        val root = JSONObject(text)
        val event = PendingEvent(
            eventId = root.getString("eventId"),
            type = DeviceEventType.valueOf(root.getString("type")),
            createdAtEpochMs = root.getLong("createdAtEpochMs"),
            body = root.getString("body"),
        )
        return Stored(event, root.takeUnless { it.isNull("deviceId") }?.optString("deviceId"))
    }

    private companion object {
        const val SUFFIX = ".evt"
        const val TEMP_SUFFIX = ".tmp"
        val EVENT_ID = Regex("^[0-9a-fA-F-]{36}$")
    }
}
