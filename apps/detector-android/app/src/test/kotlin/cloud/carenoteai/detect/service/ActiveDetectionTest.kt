package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.config.DetectionRules
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.config.DeviceSettings
import cloud.carenoteai.detect.config.MemoryConfigStorage
import cloud.carenoteai.detect.config.responseText
import cloud.carenoteai.detect.config.setDetection
import cloud.carenoteai.detect.judge.Doll
import cloud.carenoteai.detect.judge.SceneBuilder
import cloud.carenoteai.detect.judge.TEST_RULES
import cloud.carenoteai.detect.outbox.EPOCH_OFFSET_MS
import cloud.carenoteai.detect.outbox.EventOutbox
import cloud.carenoteai.detect.outbox.memorySealer
import cloud.carenoteai.detect.pose.PoseFrame
import java.nio.file.Files
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** [rules]의 값을 실은 서버 응답. 판정 결과가 시험 설정값(TEST_RULES)과 같게 나오게 합니다. */
internal fun settingsWith(version: String, rules: DetectionRules = TEST_RULES): DeviceSettings {
    val values = mapOf(
        DetectionRules.KEY_LYING_TORSO_ANGLE_DEG to rules.lyingTorsoDeg,
        DetectionRules.KEY_LYING_STILL_MOVE_RATIO to rules.stillMoveRatio,
        DetectionRules.KEY_POSTURE_STANDING_TORSO_DEG to rules.standingTorsoDeg,
        DetectionRules.KEY_POSTURE_STANDING_THIGH_RATIO to rules.standingThighRatio,
        DetectionRules.KEY_POSTURE_VOTE_WINDOW_SEC to rules.voteWindowSec,
        DetectionRules.KEY_POSTURE_MIN_LANDMARK_CONFIDENCE to rules.minLandmarkConfidence,
        DetectionRules.KEY_FALL_SCORE_THRESHOLD to rules.scoreThreshold,
        DetectionRules.KEY_FALL_CLIP_BEFORE_SEC to rules.clipBeforeSec,
        DetectionRules.KEY_FALL_HIP_DROP_WINDOW_SEC to rules.hipDropWindowSec,
        DetectionRules.KEY_FALL_HIP_DROP_RATIO to rules.hipDropRatio,
        DetectionRules.KEY_FALL_TORSO_CHANGE_DEG to rules.torsoChangeDeg,
        DetectionRules.KEY_FALL_TORSO_CHANGE_WINDOW_SEC to rules.torsoChangeWindowSec,
        DetectionRules.KEY_FALL_STILL_AFTER_LYING_SEC to rules.stillAfterLyingSec,
        DetectionRules.KEY_FALL_WEIGHT_HIP_DROP to rules.weightHipDrop,
        DetectionRules.KEY_FALL_WEIGHT_TORSO_CHANGE to rules.weightTorsoChange,
        DetectionRules.KEY_FALL_WEIGHT_BOX_FLIP to rules.weightBoxFlip,
        DetectionRules.KEY_FALL_WEIGHT_STILL to rules.weightStill,
        DetectionRules.KEY_FALL_TIME_CONTEXT_WEIGHT to rules.timeContextWeight,
        DetectionRules.KEY_ALERT_STILL_CONFIRM_SEC to rules.stillConfirmSec,
        DetectionRules.KEY_ALERT_RECOVERY_HOLD_SEC to rules.recoveryHoldSec,
    )
    return DeviceConfigRepository(MemoryConfigStorage()).accept(
        responseText(version) { data -> values.forEach { (key, value) -> data.setDetection(key, value ?: JSONObject.NULL) } },
    )
}

class ActiveDetectionTest {
    private fun fallFrames(): List<PoseFrame> = SceneBuilder(15.0).apply {
        hold(Doll.STANDING, 12.0)
        move(Doll.FLOOR, 0.6)
        hold(Doll.FLOOR, 40.0)
    }.frames

    private fun run(active: ActiveDetection, frames: List<PoseFrame>): List<PendingEvent> =
        frames.mapNotNull { active.onFrame(it, EPOCH_OFFSET_MS + it.timestampMs, it.timestampMs).fallEvent }

    @Test
    fun `판정에 쓴 서버 설정의 configVersion이 낙상 이벤트 본문에 실린다`() {
        val settings = settingsWith("a1b2c3d4e5f6")
        assertEquals(TEST_RULES, settings.rules)
        val events = run(ActiveDetection(settings), fallFrames())
        assertEquals(1, events.size)
        assertEquals("a1b2c3d4e5f6", JSONObject(events.single().body).getString("configVersion"))
    }

    @Test
    fun `새 설정을 받아도 이미 보관함에 들어간 이벤트의 버전은 바뀌지 않고 그 다음 판정부터 새 버전을 쓴다`() {
        val outbox = EventOutbox(Files.createTempDirectory("active").toFile(), memorySealer())
        val first = run(ActiveDetection(settingsWith("aaaaaaaaaaaa")), fallFrames()).single()
        outbox.add(first, "d", EPOCH_OFFSET_MS)

        // 서비스가 새 설정으로 판정기를 바꿔 끼움
        val second = run(ActiveDetection(settingsWith("bbbbbbbbbbbb")), fallFrames()).single()
        outbox.add(second, "d", EPOCH_OFFSET_MS + 1)

        val stored = outbox.pending(EPOCH_OFFSET_MS + 2, "d").associate { it.eventId to JSONObject(it.body).getString("configVersion") }
        assertEquals("aaaaaaaaaaaa", stored[first.eventId])
        assertEquals("bbbbbbbbbbbb", stored[second.eventId])
    }

    @Test
    fun `설정 값이 바뀌면 바뀐 값으로 판정한다`() {
        // 점수 기준을 넘을 수 없게 올리면 같은 장면에서 낙상이 나오지 않습니다.
        val strict = settingsWith("cccccccccccc", TEST_RULES.copy(scoreThreshold = 1000.0))
        assertEquals(0, run(ActiveDetection(strict), fallFrames()).size)
        assertNotNull(run(ActiveDetection(settingsWith("dddddddddddd")), fallFrames()).singleOrNull())
    }

    // ── 섀도 모델 결과(이슈 #651, 03 F-DET-02) ──

    /** 판정 결과에서 섀도 모델 칸과 기기가 만드는 값(eventId)을 뺀 본문 */
    private fun judgedBody(event: PendingEvent): String {
        val body = JSONObject(event.body)
        body.remove("eventId")
        body.getJSONObject("payload").remove("shadowModel")
        return body.toString()
    }

    @Test
    fun `모델이 있든 없든 같은 입력에서 규칙 판정 결과가 같다`() {
        val settings = settingsWith("a1b2c3d4e5f6")
        val frames = fallFrames()
        val without = ActiveDetection(settings) { null }
        val with = ActiveDetection(settings) { "3f9c0a1b7d2e" }
        val judgedWithout = frames.map { without.onFrame(it, EPOCH_OFFSET_MS + it.timestampMs, it.timestampMs) }
        val judgedWith = frames.map { with.onFrame(it, EPOCH_OFFSET_MS + it.timestampMs, it.timestampMs) }
        assertEquals(judgedWithout.map { it.frame }, judgedWith.map { it.frame })
        val eventsWithout = judgedWithout.mapNotNull { it.fallEvent }
        val eventsWith = judgedWith.mapNotNull { it.fallEvent }
        assertEquals(1, eventsWithout.size)
        assertEquals(eventsWithout.map(::judgedBody), eventsWith.map(::judgedBody))
        assertEquals(eventsWithout.map { it.createdAtEpochMs }, eventsWith.map { it.createdAtEpochMs })
    }

    @Test
    fun `낙상 이벤트에 가진 모델의 버전을 싣고 점수는 null이다`() {
        val event = run(ActiveDetection(settingsWith("a1b2c3d4e5f6")) { "3f9c0a1b7d2e" }, fallFrames()).single()
        val shadow = JSONObject(event.body).getJSONObject("payload").getJSONObject("shadowModel")
        assertEquals("3f9c0a1b7d2e", shadow.getString("version"))
        assertTrue(shadow.isNull("score"))
    }

    @Test
    fun `모델이 없으면 버전과 점수가 모두 null이다`() {
        val event = run(ActiveDetection(settingsWith("a1b2c3d4e5f6")) { null }, fallFrames()).single()
        val shadow = JSONObject(event.body).getJSONObject("payload").getJSONObject("shadowModel")
        assertTrue(shadow.isNull("version"))
        assertTrue(shadow.isNull("score"))
    }
}
