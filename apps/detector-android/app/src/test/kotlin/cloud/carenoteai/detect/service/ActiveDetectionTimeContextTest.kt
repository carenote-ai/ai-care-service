package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.config.DeviceSettings
import cloud.carenoteai.detect.judge.Doll
import cloud.carenoteai.detect.judge.FallFeatures
import cloud.carenoteai.detect.judge.FallScore
import cloud.carenoteai.detect.judge.SceneBuilder
import cloud.carenoteai.detect.judge.TEST_RULES
import cloud.carenoteai.detect.pose.PoseFrame
import java.time.OffsetDateTime
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/**
 * 낙상 점수의 시간대 맥락(이슈 #629, 03 F-DET-02 "시간대 맥락", 02 F-DEV-04 "기기 시각").
 * 취침 시간대(22:00~06:00, 시험 응답)와 서버 시각 차이는 같은 설정 응답에서 옵니다.
 */
class ActiveDetectionTimeContextTest {
    private val sceneStartMs = 1_000_000L

    private fun frames(): List<PoseFrame> = SceneBuilder(15.0, startMs = sceneStartMs).apply {
        hold(Doll.STANDING, 12.0)
        move(Doll.FLOOR, 0.6)
        hold(Doll.FLOOR, 40.0)
    }.frames

    /** 한국 시간 [text](`2026-12-15T23:00:00`)의 1970년부터 밀리초 */
    private fun seoul(text: String): Long = OffsetDateTime.parse("$text+09:00").toInstant().toEpochMilli()

    /**
     * 장면이 시작될 때 설정을 받았다고 봅니다. 그때 기기 시계는 [deviceClockAtStart], 서버 시각은 [serverTimeAtStart](한국 시간)입니다.
     * [serverTimeAtStart]가 `null`이면 받은 시각을 모르는 설정(시간대 맥락 없음)입니다.
     */
    private fun settings(deviceClockAtStart: Long, serverTimeAtStart: String?): DeviceSettings {
        val base = settingsWith("a1b2c3d4e5f6")
        if (serverTimeAtStart == null) return base
        val root = JSONObject(base.text)
        root.getJSONObject("meta").put("serverTime", "$serverTimeAtStart+09:00")
        return DeviceSettings.parse(root.toString(), deviceClockAtStart)
    }

    /** 프레임 시계(부팅 뒤 밀리초)와 기기 시계의 차이를 [deviceClockAtStart]로 맞춰 돌립니다. */
    private fun fall(settings: DeviceSettings, deviceClockAtStart: Long): JSONObject {
        val active = ActiveDetection(settings)
        val epochOffsetMs = deviceClockAtStart - sceneStartMs
        val event: PendingEvent = frames().mapNotNull { active.onFrame(it, epochOffsetMs + it.timestampMs, it.timestampMs).fallEvent }.single()
        return JSONObject(event.body).getJSONObject("payload")
    }

    /** 이벤트에 실린 네 특징값만의 점수(가중치 합). 서버 `recomputeFallScore`의 합과 같은 식입니다. */
    private fun fourItemSum(payload: JSONObject): Double {
        val f = payload.getJSONObject("features")
        val features = FallFeatures(
            f.getDouble("hipDropSpeed"),
            f.getDouble("torsoAngleChangeDeg"),
            f.getDouble("torsoAngleChangeSec"),
            f.getBoolean("boxRatioFlipped"),
            f.getDouble("stillSec"),
        )
        return FallScore(TEST_RULES).of(features)
    }

    @Test
    fun `취침 시간대를 모르면 가점이 없고 isSleepHours를 싣지 않는다`() {
        val clock = seoul("2026-12-15T14:00:00")
        val payload = fall(settings(clock, null), clock)
        assertFalse(payload.getJSONObject("features").has("isSleepHours"))
        assertEquals(fourItemSum(payload), payload.getDouble("score"), 0.0)
    }

    @Test
    fun `취침 시간대 밖(14시)이면 isSleepHours가 false이고 점수가 네 항목 합에 가중치를 더한 값이다`() {
        val clock = seoul("2026-12-15T14:00:00")
        val payload = fall(settings(clock, "2026-12-15T14:00:00"), clock)
        assertEquals(false, payload.getJSONObject("features").getBoolean("isSleepHours"))
        assertEquals(fourItemSum(payload) + TEST_RULES.timeContextWeight, payload.getDouble("score"), 0.0)
    }

    @Test
    fun `취침 시간대 안(23시, 03시)이면 isSleepHours가 true이고 가점이 없다`() {
        listOf("2026-12-15T23:00:00", "2026-12-16T03:00:00").forEach { time ->
            val clock = seoul(time)
            val payload = fall(settings(clock, time), clock)
            assertEquals(time, true, payload.getJSONObject("features").getBoolean("isSleepHours"))
            assertEquals(time, fourItemSum(payload), payload.getDouble("score"), 0.0)
        }
    }

    @Test
    fun `기기 시계가 앞서거나 늦어도 서버 시각으로 보정해 판정한다`() {
        // 기기 시계는 23시(취침)지만 서버 시각은 14시: 취침 시간대 아님
        val ahead = seoul("2026-12-15T23:00:00")
        val aheadPayload = fall(settings(ahead, "2026-12-15T14:00:00"), ahead)
        assertEquals(false, aheadPayload.getJSONObject("features").getBoolean("isSleepHours"))
        assertEquals(fourItemSum(aheadPayload) + TEST_RULES.timeContextWeight, aheadPayload.getDouble("score"), 0.0)

        // 기기 시계는 14시(취침 아님)지만 서버 시각은 23시: 취침 시간대
        val behind = seoul("2026-12-15T14:00:00")
        val behindPayload = fall(settings(behind, "2026-12-15T23:00:00"), behind)
        assertEquals(true, behindPayload.getJSONObject("features").getBoolean("isSleepHours"))
        assertEquals(fourItemSum(behindPayload), behindPayload.getDouble("score"), 0.0)
    }

    @Test
    fun `후보 시각으로 판정해 장면 중에 끝 시각을 넘으면 그 뒤 시각 기준이다`() {
        // 서버 시각 05:59:50에 장면이 시작되고 약 12초 뒤에 넘어짐: 후보 시각은 06:00 뒤라 취침 시간대 아님(끝 시각은 바깥쪽)
        val clock = seoul("2026-12-16T05:59:50")
        val payload = fall(settings(clock, "2026-12-16T05:59:50"), clock)
        assertEquals(false, payload.getJSONObject("features").getBoolean("isSleepHours"))
    }
}
