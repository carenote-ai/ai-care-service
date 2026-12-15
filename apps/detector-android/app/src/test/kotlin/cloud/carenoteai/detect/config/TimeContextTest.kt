package cloud.carenoteai.detect.config

import java.nio.file.Files
import java.time.LocalTime
import java.time.OffsetDateTime
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 취침 시간대와 서버 시각 보정(이슈 #629, 02 F-DEV-04 "기기 시각", 06장 1·3-9) */
class TimeContextTest {
    private fun window(start: String, end: String): SleepWindow = checkNotNull(SleepWindow.parseOrNull(start, end))

    private fun at(text: String): LocalTime = LocalTime.parse(text)

    /** 한국 시간 [text](`2026-12-15T23:00:00`)의 1970년부터 밀리초 */
    private fun seoul(text: String): Long = OffsetDateTime.parse("$text+09:00").toInstant().toEpochMilli()

    @Test
    fun `자정을 넘는 시간대 22시~06시는 23시와 03시가 안이고 14시가 밖이다`() {
        val night = window("22:00", "06:00")
        assertTrue(night.contains(at("23:00")))
        assertTrue(night.contains(at("03:00")))
        assertFalse(night.contains(at("14:00")))
    }

    @Test
    fun `자정을 넘지 않는 시간대 13시~15시는 14시가 안이고 23시와 03시가 밖이다`() {
        val nap = window("13:00", "15:00")
        assertTrue(nap.contains(at("14:00")))
        assertFalse(nap.contains(at("23:00")))
        assertFalse(nap.contains(at("03:00")))
    }

    @Test
    fun `시작 시각은 안쪽이고 끝 시각은 바깥쪽이다`() {
        val night = window("22:00", "06:00")
        assertFalse(night.contains(at("21:59:59")))
        assertTrue(night.contains(at("22:00")))
        assertTrue(night.contains(at("05:59:59")))
        assertFalse(night.contains(at("06:00")))
        val nap = window("13:00", "15:00")
        assertTrue(nap.contains(at("13:00")))
        assertFalse(nap.contains(at("15:00")))
    }

    @Test
    fun `값이 없거나 형식이 틀리거나 시작과 끝이 같으면 취침 시간대를 모른다`() {
        listOf<Pair<Any?, Any?>>(
            null to "06:00",
            "22:00" to null,
            "22:00" to JSONObject.NULL,
            "24:00" to "06:00",
            "22:00:00" to "06:00",
            "2200" to "06:00",
            22 to "06:00",
            "22:00" to "22:00",
        ).forEach { (start, end) -> assertNull("$start~$end", SleepWindow.parseOrNull(start, end)) }
    }

    @Test
    fun `기기 시계가 서버보다 늦거나 앞서도 서버 시각으로 보정한 한국 시각으로 판정한다`() {
        val serverTime = "2026-12-15T14:00:00+09:00"
        val tenMinutesMs = 10 * 60 * 1000L
        // 기기 시계가 9시간 늦음: 기기는 05시(취침)라고 보지만 서버 시각으로 14시(취침 아님)
        val late = checkNotNull(TimeContext.of("22:00", "06:00", serverTime, seoul("2026-12-15T05:00:00")))
        assertFalse(late.isSleepHoursAt(seoul("2026-12-15T05:00:00")))
        assertFalse(late.isSleepHoursAt(seoul("2026-12-15T05:00:00") + tenMinutesMs))
        // 기기 시계가 9시간 앞섬: 기기는 23시(취침)라고 보지만 서버 시각으로 14시(취침 아님)
        val early = checkNotNull(TimeContext.of("22:00", "06:00", serverTime, seoul("2026-12-15T23:00:00")))
        assertFalse(early.isSleepHoursAt(seoul("2026-12-15T23:00:00")))
        // 반대로 기기가 14시라고 봐도 서버 시각이 23시면 취침
        val behindAtNight = checkNotNull(TimeContext.of("22:00", "06:00", "2026-12-15T23:00:00+09:00", seoul("2026-12-15T14:00:00")))
        assertTrue(behindAtNight.isSleepHoursAt(seoul("2026-12-15T14:00:00")))
        assertTrue(behindAtNight.isSleepHoursAt(seoul("2026-12-15T18:00:00"))) // 서버 시각 03시
    }

    @Test
    fun `서버 시각의 시간대 표기와 상관없이 한국 시간으로 판정한다`() {
        // 서버가 UTC(`Z`)로 보내도 같은 순간이면 같은 결과
        val utc = checkNotNull(TimeContext.of("22:00", "06:00", "2026-12-15T14:00:00.000Z", seoul("2026-12-15T23:00:00")))
        val kst = checkNotNull(TimeContext.of("22:00", "06:00", "2026-12-15T23:00:00+09:00", seoul("2026-12-15T23:00:00")))
        assertEquals(kst.clockOffsetMs, utc.clockOffsetMs)
        assertTrue(utc.isSleepHoursAt(seoul("2026-12-15T23:00:00")))
    }

    @Test
    fun `서버 시각이나 받은 시각을 모르면 시간대 맥락이 없다`() {
        val receivedAt = seoul("2026-12-15T14:00:00")
        assertNull(TimeContext.of("22:00", "06:00", null, receivedAt))
        assertNull(TimeContext.of("22:00", "06:00", "어제", receivedAt))
        assertNull(TimeContext.of("22:00", "06:00", "2026-12-15T14:00:00", receivedAt))
        assertNull(TimeContext.of("22:00", "06:00", "2026-12-15T14:00:00+09:00", null))
        assertNull(TimeContext.of("22:00", "22:00", "2026-12-15T14:00:00+09:00", receivedAt))
    }

    // ── 설정 응답과 저장 ──

    @Test
    fun `설정 응답의 취침 시간대와 서버 시각, 받은 시각으로 시간대 맥락을 만든다`() {
        // 시험 응답의 meta.serverTime은 2026-12-15T09:00:00+09:00. 기기 시계가 1분 늦게 받음
        val receivedAt = seoul("2026-12-15T08:59:00")
        val settings = DeviceSettings.parse(responseText(), receivedAt)
        val context = checkNotNull(settings.timeContext)
        assertEquals(60_000L, context.clockOffsetMs)
        assertEquals(window("22:00", "06:00"), context.window)
        assertEquals(receivedAt, settings.receivedAtEpochMs)
    }

    @Test
    fun `취침 시간대나 서버 시각이 없거나 틀려도 설정은 받고 시간대 맥락만 없다`() {
        val receivedAt = seoul("2026-12-15T09:00:00")
        val edits = listOf<(JSONObject) -> Unit>(
            { it.getJSONObject("data").remove("recipient") },
            { it.getJSONObject("data").getJSONObject("recipient").remove("sleepStart") },
            { it.getJSONObject("data").getJSONObject("recipient").put("sleepEnd", "6시") },
            { it.getJSONObject("data").getJSONObject("recipient").put("sleepEnd", "22:00") },
            { it.getJSONObject("meta").remove("serverTime") },
            { it.remove("meta") },
        )
        edits.forEachIndexed { i, edit ->
            val root = JSONObject(responseText("a1b2c3d4e5f6")).also(edit)
            val settings = DeviceSettings.parse(root.toString(), receivedAt)
            assertEquals("$i", "a1b2c3d4e5f6", settings.configVersion)
            assertNull("$i", settings.timeContext)
        }
        assertNull(DeviceSettings.parse(responseText()).timeContext)
    }

    @Test
    fun `받은 시각을 응답과 함께 저장해 다시 켜도 같은 보정으로 판정한다`() {
        val file = Files.createTempDirectory("config-time").resolve("device-config.json").toFile()
        val receivedAt = seoul("2026-12-15T08:59:00")
        val accepted = DeviceConfigRepository(FileConfigStorage(file)).accept(responseText("cccccccccccc"), receivedAt)

        val restarted = DeviceConfigRepository(FileConfigStorage(file)).current()
        assertEquals("cccccccccccc", restarted.configVersion)
        assertEquals(receivedAt, restarted.receivedAtEpochMs)
        assertEquals(accepted.timeContext, restarted.timeContext)
        assertEquals(accepted.text, restarted.text)
    }

    @Test
    fun `받은 시각 없이 저장한 이전 형식의 설정도 읽고 시간대 맥락만 없다`() {
        val storage = MemoryConfigStorage()
        storage.text = responseText("dddddddddddd")
        val settings = DeviceConfigRepository(storage).current()
        assertEquals("dddddddddddd", settings.configVersion)
        assertNull(settings.receivedAtEpochMs)
        assertNull(settings.timeContext)
    }
}
