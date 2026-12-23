package cloud.carenoteai.detect.crash

import java.io.File
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** 오류 기록 하나. 오류 메시지에는 좌표·이름·토큰이 섞일 수 있어 종류와 코드 위치만 둡니다. */
data class ErrorRecord(
    val atEpochMs: Long,
    val appVersion: String,
    /** 참이면 이 오류로 앱이 종료됨, 거짓이면 막고 계속 돎 */
    val isFatal: Boolean,
    /** 어디에서 났는지(종료면 스레드 이름, 막은 오류면 작업 이름) */
    val place: String,
    /** 오류 종류와 코드 위치. 한 줄에 하나 */
    val lines: List<String>,
)

/**
 * 앱 오류를 폰에만 남깁니다(`DT-050` "최근 오류", 03 F-DEV-07). 서버로 보내지 않고 로그에도 쓰지 않습니다.
 * 가장 새 [MAX_RECORDS]개만 둡니다. 같은 자리의 막은 오류가 이어지면 시각만 새로 바꿔 다른 기록을 밀어내지 않습니다.
 * 종료 직전에도 부르므로 쓰기 실패는 조용히 넘깁니다.
 */
class ErrorLog(private val file: File, private val appVersion: String, private val clock: () -> Long) {
    @Synchronized
    fun add(error: Throwable, place: String, isFatal: Boolean) {
        try {
            val record = ErrorRecord(clock(), appVersion, isFatal, place, linesOf(error))
            val stored = read()
            val same = stored.firstOrNull { it.copy(atEpochMs = record.atEpochMs) == record }
            // 프레임마다 같은 오류가 나도 파일을 계속 쓰지 않습니다.
            if (same != null && record.atEpochMs - same.atEpochMs in 0 until REPEAT_WRITE_MS) return
            val others = stored.filterNot { it === same }
            write((listOf(record) + others).take(MAX_RECORDS))
        } catch (_: Exception) {
            // 기록하지 못해도 원래 오류 처리를 막지 않습니다.
        }
    }

    /** 새것부터. 파일이 없거나 깨졌으면 비어 있습니다. */
    @Synchronized
    fun read(): List<ErrorRecord> {
        if (!file.exists()) return emptyList()
        return try {
            val array = JSONArray(file.readText())
            (0 until array.length()).map { index ->
                val json = array.getJSONObject(index)
                val lines = json.getJSONArray("lines")
                ErrorRecord(
                    json.getLong("at"), json.getString("version"), json.getBoolean("fatal"), json.getString("place"),
                    (0 until lines.length()).map(lines::getString),
                )
            }
        } catch (_: JSONException) {
            emptyList()
        }
    }

    private fun write(records: List<ErrorRecord>) {
        val array = JSONArray()
        records.forEach {
            array.put(
                JSONObject().put("at", it.atEpochMs).put("version", it.appVersion).put("fatal", it.isFatal)
                    .put("place", it.place).put("lines", JSONArray(it.lines)),
            )
        }
        // 쓰다가 꺼져도 앞 기록이 깨지지 않게 옆 파일에 쓰고 바꿉니다.
        val next = File(file.path + ".tmp")
        next.writeText(array.toString())
        next.renameTo(file)
    }

    companion object {
        private const val MAX_RECORDS = 5 // 숫자 허용: 화면에 보일 기록 수(설정값 아님)
        private const val REPEAT_WRITE_MS = 10_000L // 숫자 허용: 같은 오류를 다시 쓰는 간격(설정값 아님)
        private const val MAX_FRAMES = 8 // 숫자 허용: 오류마다 남길 코드 위치 수(설정값 아님)
        private const val MAX_CAUSES = 3 // 숫자 허용: 따라갈 원인 수(설정값 아님)

        internal fun linesOf(error: Throwable): List<String> =
            generateSequence(error) { it.cause?.takeIf { cause -> cause !== it } }.take(MAX_CAUSES).flatMap { cause ->
                listOf(cause.javaClass.name) + cause.stackTrace.take(MAX_FRAMES).map { "  ${it.className.substringAfterLast('.')}.${it.methodName}:${it.lineNumber}" }
            }.toList()
    }
}
