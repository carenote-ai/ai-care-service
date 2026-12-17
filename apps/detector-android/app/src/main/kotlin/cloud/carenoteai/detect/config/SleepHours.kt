package cloud.carenoteai.detect.config

import java.time.Instant
import java.time.LocalTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeParseException

/**
 * 대상자의 평소 취침 시간대(02 F-RCP "평소 취침 시간대", 06장 3-9 `recipient.sleepStart`·`sleepEnd`). 한국 시간 `HH:mm`입니다.
 * - 시작이 끝보다 늦으면 자정을 넘는 시간대입니다(예: 22:00~06:00).
 * - 시작 시각은 안쪽, 끝 시각은 바깥쪽으로 봅니다(22:00~06:00이면 22:00:00은 취침, 06:00:00은 취침 아님). 명세에 없어 PR 본문 "확인이 필요한 점"에 적었습니다.
 */
data class SleepWindow(val start: LocalTime, val end: LocalTime) {
    init {
        require(start != end) { "취침 시간대의 시작과 끝이 같습니다." }
    }

    fun contains(time: LocalTime): Boolean =
        if (start < end) time >= start && time < end else time >= start || time < end

    companion object {
        /** contracts `TimeOfDay`(`HH:mm`, 00:00~23:59) */
        private val TIME_OF_DAY = Regex("""^([01]\d|2[0-3]):[0-5]\d$""")

        /**
         * 서버 응답의 두 값에서 만듭니다. 값이 없거나 형식이 틀리면 `null`(취침 시간대를 모름)입니다.
         * 시작과 끝이 같으면 뜻이 명세에 없어 모르는 것으로 봅니다(PR 본문 "확인이 필요한 점").
         */
        fun parseOrNull(start: Any?, end: Any?): SleepWindow? {
            if (start !is String || end !is String || !TIME_OF_DAY.matches(start) || !TIME_OF_DAY.matches(end)) {
                return null
            }
            val from = LocalTime.parse(start)
            val to = LocalTime.parse(end)
            return if (from == to) null else SleepWindow(from, to)
        }
    }
}

/**
 * 취침 시간대 판정에 쓰는 값 한 묶음(02 F-DEV-04 "기기 시각", 06장 1 "서버 시각"·3-9). 취침 시간대와 시계 차이는 같은 설정 응답에서 옵니다.
 * [clockOffsetMs]는 그 응답의 `meta.serverTime`에서 응답을 받은 때의 기기 시각을 뺀 값입니다. 기기 시계가 서버보다 늦으면 양수입니다.
 * 판정은 기기 시각에 이 차이를 더한 시각을 한국 시간(`Asia/Seoul` 고정)으로 바꿔 봅니다.
 */
data class TimeContext(val window: SleepWindow, val clockOffsetMs: Long) {
    /** 기기 시각 [deviceEpochMs](1970년부터의 밀리초)가 평소 취침 시간대인지 */
    fun isSleepHoursAt(deviceEpochMs: Long): Boolean =
        window.contains(Instant.ofEpochMilli(deviceEpochMs + clockOffsetMs).atZone(SEOUL).toLocalTime())

    companion object {
        val SEOUL: ZoneId = ZoneId.of("Asia/Seoul")

        /**
         * 설정 응답의 `data.recipient`와 `meta.serverTime`, 응답을 받은 때의 기기 시각에서 만듭니다.
         * 하나라도 없거나 형식이 틀리면 `null`입니다. 부르는 쪽은 시간대 가점을 더하지 않고 `isSleepHours`도 싣지 않습니다(지금 동작).
         */
        fun of(recipientStart: Any?, recipientEnd: Any?, serverTime: Any?, receivedAtEpochMs: Long?): TimeContext? {
            val window = SleepWindow.parseOrNull(recipientStart, recipientEnd) ?: return null
            val serverMs = serverEpochMsOrNull(serverTime) ?: return null
            val receivedAt = receivedAtEpochMs ?: return null
            return TimeContext(window, serverMs - receivedAt)
        }

        /** `2026-12-08T09:00:00+09:00`·`2026-12-08T00:00:00.000Z`처럼 시간대가 붙은 ISO 시각 */
        private fun serverEpochMsOrNull(value: Any?): Long? {
            if (value !is String) return null
            return try {
                OffsetDateTime.parse(value).toInstant().toEpochMilli()
            } catch (e: DateTimeParseException) {
                null
            }
        }
    }
}
