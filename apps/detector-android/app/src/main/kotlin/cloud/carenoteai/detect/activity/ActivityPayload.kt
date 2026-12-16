package cloud.carenoteai.detect.activity

import java.time.Instant
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject

private val SECOND_MS = TimeUnit.SECONDS.toMillis(1).toDouble()
private val SECONDS_PER_MINUTE = TimeUnit.MINUTES.toSeconds(1).toDouble()

/**
 * contracts `ActivityBatchPayload`. 초는 정수입니다. 네 값을 따로 반올림하면 합이 60초를 넘어 서버가 묶음 전체를 받지 않을 수 있으므로,
 * 누적 합을 반올림해 차이를 나눕니다(합 = 전체를 반올림한 값).
 */
fun ActivityHour.toPayload(): JSONObject {
    val buckets = JSONArray()
    minutes.forEach { minute ->
        var totalMs = 0L
        var usedSec = 0L
        fun seconds(ms: Long): Long {
            totalMs += ms
            val sec = Math.round(totalMs / SECOND_MS) - usedSec
            usedSec += sec
            return sec
        }
        buckets.put(
            JSONObject()
                .put("standingSec", seconds(minute.standingMs))
                .put("sittingSec", seconds(minute.sittingMs))
                .put("lyingSec", seconds(minute.lyingMs))
                .put("absentSec", seconds(minute.absentMs))
                .put("activityIndex", java.lang.Long.bitCount(minute.movedSeconds) / SECONDS_PER_MINUTE),
        )
    }
    return JSONObject()
        .put("hourStart", Instant.ofEpochMilli(hourStartEpochMs).toString())
        .put("buckets", buckets)
        .put("cancelledFallCandidates", cancelledFallCandidates)
}
