package cloud.carenoteai.detect.outbox

import cloud.carenoteai.detect.api.DeviceEventType
import cloud.carenoteai.detect.api.PendingEvent
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import org.json.JSONException
import org.json.JSONObject

/**
 * 보내지 못한 낙상·누움 기록의 보관함(03 F-DET-03 6번, 이슈 #112 할 일 3번).
 * - 기록 하나를 파일 하나로 두고 [Sealer]로 암호화합니다. 파일 이름은 `eventId`라 같은 이벤트를 두 번 쌓지 않습니다.
 * - 상한은 최근 [OutboxPolicy.MAX_AGE_MS] 또는 [OutboxPolicy.MAX_EVENTS]건입니다. 넘으면 오래된 것부터 지웁니다.
 * - 쌓는 종류는 [DeviceEventType.isRetained]인 것뿐입니다. heartbeat·활동 요약은 받지 않습니다.
 * - 열지 못하는 파일(키가 바뀜, 망가짐)은 다시 보낼 수 없으므로 지웁니다.
 * 한 스레드([EventSender]의 실행기)에서만 부릅니다.
 */
class EventOutbox(private val dir: File, private val sealer: Sealer) {
    /** 쌓고 상한을 맞춥니다. 상한 때문에 지운 기록 수를 돌려줍니다. */
    fun add(event: PendingEvent, nowEpochMs: Long): Int {
        require(event.type.isRetained) { "보관함에 쌓지 않는 종류입니다: ${event.type}" }
        dir.mkdirs()
        val target = fileOf(event.eventId)
        val temp = File(dir, event.eventId + TEMP_SUFFIX)
        temp.writeBytes(sealer.seal(encode(event).toByteArray(Charsets.UTF_8)))
        if (!temp.renameTo(target)) {
            temp.delete()
            throw IOException("보관함에 쓰지 못했습니다.")
        }
        val before = readAll().size
        return before - prune(nowEpochMs).size
    }

    /** 오래된 것부터. 상한을 넘은 기록은 지운 뒤 돌려줍니다. */
    fun pending(nowEpochMs: Long): List<PendingEvent> = prune(nowEpochMs)

    fun remove(eventId: String) {
        fileOf(eventId).delete()
    }

    fun clear() {
        dir.listFiles()?.forEach { it.delete() }
    }

    fun count(): Int = dir.listFiles { file -> file.name.endsWith(SUFFIX) }?.size ?: 0

    private fun prune(nowEpochMs: Long): List<PendingEvent> {
        val all = readAll().sortedWith(compareBy<PendingEvent> { it.createdAtEpochMs }.thenBy { it.eventId })
        val fresh = all.filter { nowEpochMs - it.createdAtEpochMs <= OutboxPolicy.MAX_AGE_MS }
        val kept = fresh.takeLast(OutboxPolicy.MAX_EVENTS)
        val keptIds = kept.mapTo(HashSet()) { it.eventId }
        all.filterNot { it.eventId in keptIds }.forEach { remove(it.eventId) }
        return kept
    }

    private fun readAll(): List<PendingEvent> {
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

    private fun encode(event: PendingEvent): String = JSONObject()
        .put("eventId", event.eventId)
        .put("type", event.type.name)
        .put("createdAtEpochMs", event.createdAtEpochMs)
        .put("body", event.body)
        .toString()

    private fun decode(text: String): PendingEvent {
        val root = JSONObject(text)
        return PendingEvent(
            eventId = root.getString("eventId"),
            type = DeviceEventType.valueOf(root.getString("type")),
            createdAtEpochMs = root.getLong("createdAtEpochMs"),
            body = root.getString("body"),
        )
    }

    private companion object {
        const val SUFFIX = ".evt"
        const val TEMP_SUFFIX = ".tmp"
        val EVENT_ID = Regex("^[0-9a-fA-F-]{36}$")
    }
}
