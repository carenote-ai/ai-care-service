package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.config.DeviceSettings
import cloud.carenoteai.detect.config.responseText
import cloud.carenoteai.detect.config.setDetection
import cloud.carenoteai.detect.judge.Doll
import cloud.carenoteai.detect.judge.SceneBuilder
import cloud.carenoteai.detect.pose.PoseFrame
import java.time.OffsetDateTime
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 장시간 누움 이벤트가 서버 설정·서버 시각 차이·회복 확인 대기를 쓰는지(이슈 #175, 03 F-DET-04). 시연값으로 시험합니다. */
class ActiveDetectionLyingTest {
    private val sceneStartMs = 1_000_000L

    private fun seoul(text: String): Long = OffsetDateTime.parse("$text+09:00").toInstant().toEpochMilli()

    /** 침실 카메라, 기준선 없음, 시연값(바닥 1분, 낮 2분, 취침 3분, 회복 뒤 1분). 서버 시각은 [serverTime](한국 시간), 받은 때의 기기 시계는 [deviceClock]입니다. */
    private fun settings(serverTime: String, deviceClock: Long, floorLineY: Any? = JSONObject.NULL): DeviceSettings {
        val text = responseText("a1b2c3d4e5f6") { data ->
            data.setDetection("lying.floorStillMin", 1)
            data.setDetection("lying.nonBedroomStillMin", 1)
            data.setDetection("lying.daytimeStillMin", 2)
            data.setDetection("lying.sleepStillMin", 3)
            data.setDetection("lying.afterRecoveryStillMin", 1)
            data.getJSONObject("device").put("location", "BEDROOM").put("floorLineY", floorLineY)
        }
        val root = JSONObject(text)
        root.getJSONObject("meta").put("serverTime", "$serverTime+09:00")
        return DeviceSettings.parse(root.toString(), deviceClock)
    }

    private fun frames(sec: Double): List<PoseFrame> = SceneBuilder(15.0, startMs = sceneStartMs).apply {
        hold(Doll.STANDING, 2.0)
        move(Doll.BED, 3.0)
        hold(Doll.BED, sec)
    }.frames

    private fun lyingPayloads(active: ActiveDetection, frames: List<PoseFrame>, deviceClockAtStart: Long): List<JSONObject> {
        val epochOffsetMs = deviceClockAtStart - sceneStartMs
        return frames.mapNotNull { active.onFrame(it, epochOffsetMs + it.timestampMs, it.timestampMs).lyingEvent }.map { JSONObject(it.body) }
    }

    @Test
    fun `기기 시계가 1시간 느려도 서버 시각 기준으로 취침 시간대를 정한다`() {
        // 서버 시각은 22:30(취침 시간대)인데 기기 시계는 21:30(취침 시간대 밖)을 가리킨다.
        val clock = seoul("2026-12-15T21:30:00")
        val slow = settings("2026-12-15T22:30:00", clock)
        assertNull("2분(낮 기준)에는 보내지 않는다. 취침 시간대라 3분이어야 한다", lyingPayloads(ActiveDetection(slow), frames(150.0), clock).firstOrNull())
        val body = lyingPayloads(ActiveDetection(slow), frames(210.0), clock).single()
        assertEquals("SLEEP_BEDROOM", body.getJSONObject("payload").getString("rule"))
        assertEquals("LYING_DETECTED", body.getString("type"))
    }

    @Test
    fun `기기 시계와 서버 시각이 같고 취침 시간대 밖이면 2분에 DAYTIME으로 보낸다`() {
        val clock = seoul("2026-12-15T14:00:00")
        val body = lyingPayloads(ActiveDetection(settings("2026-12-15T14:00:00", clock)), frames(150.0), clock).single()
        assertEquals("DAYTIME", body.getJSONObject("payload").getString("rule"))
        assertEquals("a1b2c3d4e5f6", body.getString("configVersion"))
    }

    @Test
    fun `상태 조회가 회복 확인 대기라고 알린 동안만 1분에 AFTER_RECOVERY로 보낸다`() {
        val clock = seoul("2026-12-15T14:00:00")
        val settings = settings("2026-12-15T14:00:00", clock)
        var isPending = true
        val pending = lyingPayloads(ActiveDetection(settings, isRecoveryPending = { isPending }), frames(90.0), clock)
        assertEquals("AFTER_RECOVERY", pending.single().getJSONObject("payload").getString("rule"))
        isPending = false
        assertTrue(lyingPayloads(ActiveDetection(settings, isRecoveryPending = { isPending }), frames(90.0), clock).isEmpty())
    }

    @Test
    fun `설정 버전이 같아도 새로 받은 바닥 기준선을 판정에 쓴다`() {
        val clock = seoul("2026-12-15T14:00:00")
        val withoutLine = settings("2026-12-15T14:00:00", clock)
        val active = ActiveDetection(withoutLine)
        // 기준선을 침대 엉덩이 높이에 저장한 뒤 같은 버전의 설정이 다시 옴
        active.updateDevice(settings("2026-12-15T14:00:00", clock, floorLineY = Doll.BED.hipY))
        val body = lyingPayloads(active, frames(90.0), clock).single()
        assertEquals("FLOOR", body.getJSONObject("payload").getString("rule"))
    }

    @Test
    fun `사건이 끝나 누움 구간을 새로 세면 같은 자리에 계속 누워 있어도 다시 보낸다`() {
        val clock = seoul("2026-12-15T14:00:00")
        val active = ActiveDetection(settings("2026-12-15T14:00:00", clock))
        val epochOffsetMs = clock - sceneStartMs
        var count = 0
        var isRestarted = false
        for (frame in frames(500.0)) {
            if (active.onFrame(frame, epochOffsetMs + frame.timestampMs, frame.timestampMs).lyingEvent != null) count++
            if (count == 1 && !isRestarted) {
                active.restartLying()
                isRestarted = true
            }
        }
        assertEquals(2, count)
    }
}
