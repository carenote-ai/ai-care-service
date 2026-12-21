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
import cloud.carenoteai.detect.shadow.ShadowModelRunner
import cloud.carenoteai.detect.shadow.ShadowModelSource
import cloud.carenoteai.detect.shadow.ShadowRecordGate
import cloud.carenoteai.detect.shadow.ShadowScorer
import java.io.File
import java.nio.file.Files
import java.util.concurrent.Executor
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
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

    // ── 섀도 모델(이슈 #596). 모델이 있든 없든, 실패하든 규칙 판정과 이벤트 전송은 같아야 합니다(03 F-DET-02, 완료 조건 P1) ──

    private val shaA = "3f9c0a1b7d2e" + "0".repeat(52)

    private class Source(private val sha256: String?) : ShadowModelSource {
        override fun currentSha256(): String? = sha256
        override fun currentFile(): File? = sha256?.let { File("$it.onnx") }
    }

    private class Runner(private val logit: () -> Float) : ShadowModelRunner {
        override fun fallLogit(features: FloatArray, frames: Int): Float = logit()
        override fun close() = Unit
    }

    /** 서비스와 같이 판정 뒤에 같은 프레임을 섀도에 넘깁니다(섀도 스레드 대신 그 자리에서 돌림). */
    private class Shadowed(sha256: String?, logit: () -> Float) {
        val candidates = mutableListOf<Long>()
        val scorer = ShadowScorer(
            Source(sha256),
            Executor { it.run() },
            historyMs = { 120_000L },
            openRunner = { Runner(logit) },
            onCandidate = { candidates += it },
        )
    }

    private fun runShadowed(active: ActiveDetection, shadow: Shadowed?, frames: List<PoseFrame>): List<ActiveDetection.Judged> =
        frames.map { frame ->
            active.onFrame(frame, EPOCH_OFFSET_MS + frame.timestampMs, frame.timestampMs).also { shadow?.scorer?.offer(frame, 15) }
        }

    private fun shadowOf(event: PendingEvent): JSONObject = JSONObject(event.body).getJSONObject("payload").getJSONObject("shadowModel")

    @Test
    fun `모델이 있든 없든 실패하든 같은 입력에서 규칙 판정 결과와 이벤트가 같다`() {
        val settings = settingsWith("a1b2c3d4e5f6")
        val frames = fallFrames()
        val runs = listOf(
            null,
            Shadowed(null) { 0f },
            Shadowed(shaA) { 4f },
            Shadowed(shaA) { throw IllegalStateException("추론 실패") },
        ).map { shadow -> runShadowed(if (shadow == null) ActiveDetection(settings) else ActiveDetection(settings, shadow = shadow.scorer), shadow, frames) }
        val base = runs.first()
        assertEquals(1, base.mapNotNull { it.fallEvent }.size)
        for (other in runs.drop(1)) {
            assertEquals(base.map { it.frame }, other.map { it.frame })
            assertEquals(base.map { it.fallEvent == null }, other.map { it.fallEvent == null })
            assertEquals(base.mapNotNull { it.fallEvent }.map(::judgedBody), other.mapNotNull { it.fallEvent }.map(::judgedBody))
            assertEquals(base.mapNotNull { it.fallEvent }.map { it.createdAtEpochMs }, other.mapNotNull { it.fallEvent }.map { it.createdAtEpochMs })
            assertEquals(base.map { it.lyingEvent == null }, other.map { it.lyingEvent == null })
        }
    }

    @Test
    fun `낙상 이벤트에 모델 버전과 clip 구간의 가장 큰 창 점수를 싣는다`() {
        val shadow = Shadowed(shaA) { 2f }
        val event = runShadowed(ActiveDetection(settingsWith("a1b2c3d4e5f6"), shadow = shadow.scorer), shadow, fallFrames()).mapNotNull { it.fallEvent }.single()
        val result = shadowOf(event)
        assertEquals("3f9c0a1b7d2e", result.getString("version"))
        assertEquals(1.0 / (1.0 + Math.exp(-2.0)), result.getDouble("score"), 1e-9)
        assertEquals(setOf("version", "score"), result.keys().asSequence().toSet())
    }

    @Test
    fun `추론이 실패하면 버전은 싣고 점수는 null이다`() {
        val shadow = Shadowed(shaA) { throw IllegalStateException("추론 실패") }
        val event = runShadowed(ActiveDetection(settingsWith("a1b2c3d4e5f6"), shadow = shadow.scorer), shadow, fallFrames()).mapNotNull { it.fallEvent }.single()
        assertEquals("3f9c0a1b7d2e", shadowOf(event).getString("version"))
        assertTrue(shadowOf(event).isNull("score"))
    }

    @Test
    fun `모델이 없으면 버전과 점수가 모두 null이다`() {
        val shadow = Shadowed(null) { 0f }
        val event = runShadowed(ActiveDetection(settingsWith("a1b2c3d4e5f6"), shadow = shadow.scorer), shadow, fallFrames()).mapNotNull { it.fallEvent }.single()
        assertTrue(shadowOf(event).isNull("version"))
        assertTrue(shadowOf(event).isNull("score"))
    }

    @Test
    fun `규칙 후보가 있는 프레임을 섀도에 알린다`() {
        val shadow = Shadowed(shaA) { 0f }
        val judged = runShadowed(ActiveDetection(settingsWith("a1b2c3d4e5f6"), shadow = shadow.scorer), shadow, fallFrames())
        val fall = judged.mapNotNull { it.frame?.fall }.single()
        assertTrue(shadow.candidates.isNotEmpty())
        assertTrue(shadow.candidates.all { it in fall.candidateAtMs..fall.confirmedAtMs })
        // 서 있는 동안(후보 전)은 알리지 않음
        assertTrue(shadow.candidates.first() >= fall.candidateAtMs)
    }

    @Test
    fun `규칙 후보가 없을 때만 기록 전용 메시지를 정하고 낙상 판정과 이벤트는 그대로다`() {
        val settings = settingsWith("a1b2c3d4e5f6")
        val gate = ShadowRecordGate(rules = { settings.shadowRecord }, lookbackMs = { 10_000L })
        val records = mutableListOf<PendingEvent>()
        val scorer = ShadowScorer(
            Source(shaA),
            Executor { it.run() },
            historyMs = { 120_000L },
            openRunner = { Runner { 4f } }, // 모든 창이 기준(0.58)을 넘음
            onWindow = { window ->
                if (gate.decide(window, EPOCH_OFFSET_MS)) {
                    records += PendingEvent.shadowFallRecord(window.endMs + EPOCH_OFFSET_MS, window.version, window.score, settings.configVersion, EPOCH_OFFSET_MS + window.endMs)
                }
            },
            onCandidate = gate::onRuleCandidate,
        )
        // 서 있기만 함: 규칙 후보가 없으니 기록 전용 메시지 하나(그 뒤는 300초 간격 제한), 낙상 이벤트 없음
        val standing = SceneBuilder(15.0).apply { hold(Doll.STANDING, 20.0) }.frames
        val active = ActiveDetection(settings, shadow = scorer)
        val judged = standing.map { frame -> active.onFrame(frame, EPOCH_OFFSET_MS + frame.timestampMs, frame.timestampMs).also { scorer.offer(frame, 15) } }
        assertTrue(judged.all { it.fallEvent == null && it.lyingEvent == null })
        val record = records.single()
        assertEquals("SHADOW_FALL_RECORD", JSONObject(record.body).getString("type"))
        assertFalse(JSONObject(record.body).getJSONObject("payload").has("clip"))

        // 낙상 장면: 후보가 생긴 뒤 10초 안에 끝난 창으로는 보내지 않음(간격 제한을 0으로 둔 새 판정기)
        val gate2 = ShadowRecordGate(rules = { settings.shadowRecord?.copy(recordMinIntervalSec = 0) }, lookbackMs = { 10_000L })
        val decided = mutableListOf<Pair<Long, Boolean>>()
        val scorer2 = ShadowScorer(
            Source(shaA),
            Executor { it.run() },
            historyMs = { 120_000L },
            openRunner = { Runner { 4f } },
            onWindow = { decided += it.endMs to gate2.decide(it, EPOCH_OFFSET_MS) },
            onCandidate = gate2::onRuleCandidate,
        )
        val active2 = ActiveDetection(settings, shadow = scorer2)
        val fallJudged = fallFrames().map { frame -> active2.onFrame(frame, EPOCH_OFFSET_MS + frame.timestampMs, frame.timestampMs).also { scorer2.offer(frame, 15) } }
        val fall = fallJudged.mapNotNull { it.frame?.fall }.single()
        assertEquals(1, fallJudged.mapNotNull { it.fallEvent }.size)
        assertTrue(decided.filter { (end, _) -> end in fall.candidateAtMs..fall.confirmedAtMs }.none { it.second })
        assertTrue(decided.filter { (end, _) -> end < fall.candidateAtMs }.all { it.second })
    }

    // ── 감지 중에 새 설정을 받을 때(이슈 #632) ──

    private val version: (PendingEvent) -> String = { JSONObject(it.body).getString("configVersion") }

    private fun step(active: ActiveDetection, frames: List<PoseFrame>): List<ActiveDetection.Judged> =
        frames.map { active.onFrame(it, EPOCH_OFFSET_MS + it.timestampMs, it.timestampMs) }

    /** 낙상 장면에서 무동작 확인 중(누운 지 5초)인 곳까지와 나머지 */
    private fun duringConfirm(frames: List<PoseFrame>): Pair<List<PoseFrame>, List<PoseFrame>> {
        val cut = ((12.0 + 0.6 + 5.0) * 15).toInt()
        return frames.take(cut) to frames.drop(cut)
    }

    /** 새 값으로 판정하면 낙상이 나올 수 없는 설정. 확정이 나오면 옛 값으로 판정한 것입니다. */
    private fun strictSettings(version: String) = settingsWith(version, TEST_RULES.copy(scoreThreshold = 1000.0))

    @Test
    fun `무동작 확인 중에 새 설정을 받아도 후보를 옛 값과 옛 버전으로 확정하고 그 다음 프레임부터 새 설정을 쓴다`() {
        val active = ActiveDetection(settingsWith("aaaaaaaaaaaa"))
        val (before, after) = duringConfirm(fallFrames())
        assertTrue(step(active, before).all { it.fallEvent == null })

        assertFalse(active.offer(strictSettings("bbbbbbbbbbbb")))
        assertEquals("aaaaaaaaaaaa", active.settings.configVersion)

        val judged = step(active, after)
        assertEquals("aaaaaaaaaaaa", version(judged.mapNotNull { it.fallEvent }.single()))
        val confirmedAt = judged.indexOfFirst { it.fallEvent != null }
        assertEquals(listOf(confirmedAt + 1), judged.indices.filter { judged[it].isSettingsApplied })
        assertEquals("bbbbbbbbbbbb", active.settings.configVersion)
    }

    @Test
    fun `새 설정을 미룬 동안 일어나면 후보를 취소하고 취소 수를 이어서 센다`() {
        val active = ActiveDetection(settingsWith("aaaaaaaaaaaa"))
        val scene = SceneBuilder(15.0).apply {
            hold(Doll.STANDING, 12.0)
            move(Doll.FLOOR, 0.6)
            hold(Doll.FLOOR, 5.0)
            move(Doll.STANDING, 1.0)
            hold(Doll.STANDING, 20.0)
            move(Doll.FLOOR, 0.6)
            hold(Doll.FLOOR, 5.0)
            move(Doll.STANDING, 1.0)
            hold(Doll.STANDING, 20.0)
        }.frames
        val (before, after) = duringConfirm(scene)
        step(active, before)
        active.offer(settingsWith("bbbbbbbbbbbb"))

        val judged = step(active, after)
        assertEquals(1, judged.count { it.isSettingsApplied })
        assertEquals("bbbbbbbbbbbb", active.settings.configVersion)
        assertEquals(2, active.cancelledCandidateCount)
        assertTrue(judged.all { it.fallEvent == null })
    }

    @Test
    fun `같은 버전 설정은 아무것도 바꾸지 않고 미뤄 둔 설정은 가장 새 것만 남긴다`() {
        val first = settingsWith("aaaaaaaaaaaa")
        val active = ActiveDetection(first)
        assertFalse(active.offer(strictSettings("aaaaaaaaaaaa")))
        assertSame(first, active.settings)

        val (before, after) = duringConfirm(fallFrames())
        step(active, before)
        active.offer(settingsWith("bbbbbbbbbbbb"))
        active.offer(settingsWith("cccccccccccc"))
        step(active, after)
        assertEquals("cccccccccccc", active.settings.configVersion)

        // 미룬 사이에 서버 설정이 지금 버전으로 돌아오면 미뤄 둔 것을 버립니다.
        val reverted = ActiveDetection(first)
        step(reverted, before)
        reverted.offer(settingsWith("bbbbbbbbbbbb"))
        reverted.offer(first)
        assertTrue(step(reverted, after).none { it.isSettingsApplied })
        assertSame(first, reverted.settings)
    }

    @Test
    fun `설정을 바꾼 직후의 낙상도 클립에 직전 좌표가 남아 있다`() {
        val active = ActiveDetection(settingsWith("aaaaaaaaaaaa"))
        val frames = fallFrames()
        val cut = (10.0 * 15).toInt()
        step(active, frames.take(cut))
        assertTrue(active.offer(settingsWith("bbbbbbbbbbbb")))

        val judged = step(active, frames.drop(cut))
        assertEquals("bbbbbbbbbbbb", version(judged.mapNotNull { it.fallEvent }.single()))
        // 서버 좌표 정합성 기준: fps × fall.clip_before_sec의 절반 이상
        val clip = judged.mapNotNull { it.frame?.fall }.single().clip
        assertTrue("클립 프레임 ${clip.size}", clip.size >= 15 * TEST_RULES.clipBeforeSec / 2)
    }
}
