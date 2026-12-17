package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.config.LyingRules
import cloud.carenoteai.detect.pose.PoseFrame
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 장시간 누움 판정(03 F-DET-04, 이슈 #175). 시연값(바닥 1분, 침실 외 1분, 낮 2분, 취침 3분, 회복 뒤 1분)으로 봅니다. */
class LyingJudgeTest {
    private val rules = LyingRules(
        stillWindowSec = 60.0,
        floorMarginRatio = 0.1,
        floorStillMin = 1.0,
        nonBedroomStillMin = 1.0,
        daytimeStillMin = 2.0,
        sleepStillMin = 3.0,
        afterRecoveryStillMin = 1.0,
    )

    private val bedroomDay = LyingContext(isBedroom = true, floorLineY = null, isSleepHours = false, isRecoveryPending = false)

    /** 프레임마다 낙상 판정기를 거쳐 자세·위치를 얻고 누움 판정기에 넣습니다. 누움이 확정된 프레임의 결과만 모읍니다. */
    private fun run(frames: List<PoseFrame>, context: (Long) -> LyingContext, judge: LyingJudge = newJudge()): List<LyingDetection> {
        val fall = FallJudge(TEST_RULES)
        return frames.mapNotNull { frame ->
            val judged = fall.onFrame(frame) ?: return@mapNotNull null
            judge.onFrame(frame, judged, context(judged.atMs))
        }
    }

    private fun newJudge() = LyingJudge(rules, TEST_RULES.stillMoveRatio, TEST_RULES.clipBeforeSec)

    private fun lieFor(sec: Double, doll: Doll = Doll.BED): List<PoseFrame> = scene {
        hold(Doll.STANDING, 2.0)
        move(doll, 3.0)
        hold(doll, sec)
    }

    @Test
    fun `바닥에 누워 시연값 1분 움직이지 않으면 FLOOR로 한 번만 확정한다`() {
        val frames = lieFor(240.0, Doll.FLOOR)
        val context = LyingContext(isBedroom = true, floorLineY = Doll.FLOOR.hipY, isSleepHours = true, isRecoveryPending = false)
        val found = run(frames, { context })
        assertEquals(1, found.size)
        assertEquals(LyingRuleKind.FLOOR, found.single().rule)
        assertTrue(found.single().stillSec >= 60.0)
    }

    @Test
    fun `기준선이 없으면 바닥 조건만 건너뛰고 침실 외 카메라는 1분에 NON_BEDROOM으로 확정한다`() {
        val found = run(lieFor(90.0), { LyingContext(isBedroom = false, floorLineY = null, isSleepHours = false, isRecoveryPending = false) })
        assertEquals(LyingRuleKind.NON_BEDROOM, found.single().rule)
    }

    @Test
    fun `기준선이 없어도 침실 낮에는 2분 무동작이면 DAYTIME으로 보내고 그 전에는 보내지 않는다`() {
        val frames = lieFor(150.0)
        val found = run(frames, { bedroomDay })
        assertEquals(LyingRuleKind.DAYTIME, found.single().rule)
        val before = run(lieFor(100.0), { bedroomDay })
        assertTrue("2분이 되기 전에는 보내지 않는다", before.isEmpty())
    }

    @Test
    fun `기준선이 있어도 엉덩이가 기준선에서 멀면 바닥 조건은 건너뛴다`() {
        // 침대(엉덩이 0.62)에 누웠고 기준선은 0.82: 차이 0.2 > 0.1
        val context = LyingContext(isBedroom = true, floorLineY = 0.82, isSleepHours = false, isRecoveryPending = false)
        assertTrue(run(lieFor(90.0), { context }).isEmpty())
    }

    @Test
    fun `취침 시간대 침실은 3분 무동작이어야 SLEEP_BEDROOM으로 보낸다`() {
        val sleeping = LyingContext(isBedroom = true, floorLineY = null, isSleepHours = true, isRecoveryPending = false)
        assertTrue("취침 시간대는 2분에 보내지 않는다", run(lieFor(150.0), { sleeping }).isEmpty())
        assertEquals(LyingRuleKind.SLEEP_BEDROOM, run(lieFor(210.0), { sleeping }).single().rule)
    }

    @Test
    fun `회복 확인 대기 중이면 장소와 시간대와 관계없이 1분에 AFTER_RECOVERY로 보낸다`() {
        val pending = LyingContext(isBedroom = true, floorLineY = null, isSleepHours = true, isRecoveryPending = true)
        assertEquals(LyingRuleKind.AFTER_RECOVERY, run(lieFor(90.0), { pending }).single().rule)
        val notPending = pending.copy(isRecoveryPending = false)
        assertTrue("회복 확인 대기가 아니면 이 조건으로는 가지 않는다", run(lieFor(90.0), { notPending }).isEmpty())
    }

    @Test
    fun `취침 시간대를 모르면 취침 시간대 침실 기준은 건너뛰고 비취침 기준을 쓴다`() {
        val unknown = LyingContext(isBedroom = true, floorLineY = null, isSleepHours = null, isRecoveryPending = false)
        assertEquals(LyingRuleKind.DAYTIME, run(lieFor(150.0), { unknown }).single().rule)
    }

    @Test
    fun `침실 여부를 모르면 침실 외와 취침 시간대 침실 기준을 건너뛴다`() {
        val unknown = LyingContext(isBedroom = null, floorLineY = null, isSleepHours = true, isRecoveryPending = false)
        assertTrue(run(lieFor(240.0), { unknown }).isEmpty())
    }

    @Test
    fun `같은 누움 구간에서 조건을 계속 채워도 한 번만 보내고 일어났다 다시 누우면 새로 센다`() {
        val frames = scene {
            hold(Doll.STANDING, 2.0)
            move(Doll.BED, 3.0)
            hold(Doll.BED, 200.0)
            move(Doll.STANDING, 3.0)
            hold(Doll.STANDING, 3.0)
            move(Doll.BED, 3.0)
            hold(Doll.BED, 200.0)
        }
        assertEquals(2, run(frames, { bedroomDay }).size)
    }

    @Test
    fun `사건이 끝나 구간을 새로 세면 계속 누워 있어도 다시 보낸다`() {
        val judge = newJudge()
        val fall = FallJudge(TEST_RULES)
        val frames = lieFor(500.0)
        var count = 0
        var restarted = false
        for (frame in frames) {
            val judged = fall.onFrame(frame) ?: continue
            if (judge.onFrame(frame, judged, bedroomDay) != null) count++
            if (!restarted && count == 1) {
                judge.restart()
                restarted = true
            }
        }
        assertEquals(2, count)
    }

    @Test
    fun `중간에 크게 움직이면 무동작 시간을 처음부터 다시 센다`() {
        val frames = scene {
            hold(Doll.STANDING, 2.0)
            move(Doll.BED, 3.0)
            hold(Doll.BED, 80.0)
            move(Doll.BED.copy(hipX = 0.4), 2.0) // 몸 한 길이쯤 이동
            hold(Doll.BED.copy(hipX = 0.4), 80.0)
        }
        // 이동 뒤 무동작 구간이 2분에 못 미치므로 낮 기준(2분)을 채우지 못한다
        assertTrue(run(frames, { bedroomDay }).isEmpty())
    }

    @Test
    fun `이벤트에 누움 시작 시각과 직전 10초 좌표가 실린다`() {
        val found = run(lieFor(150.0), { bedroomDay }).single()
        assertNotNull(found.clip.firstOrNull())
        val span = found.clip.last().atMs - found.clip.first().atMs
        assertTrue("직전 10초 안팎", span in 9_000..10_000)
        val payload = found.toPayload(epochOffsetMs = 0)
        assertEquals("DAYTIME", payload.getString("rule"))
        assertTrue(payload.has("lyingSince"))
        assertEquals(found.stillSec, payload.getDouble("stillSec"), 0.0)
        assertEquals(found.clip.size, payload.getJSONObject("clip").getJSONArray("frames").length())
    }

    @Test
    fun `사람이 보이지 않아도 짧으면 누움 구간을 이어 센다`() {
        val frames = scene {
            hold(Doll.STANDING, 2.0)
            move(Doll.BED, 3.0)
            hold(Doll.BED, 70.0)
            nobody(5.0)
            hold(Doll.BED, 70.0)
        }
        assertEquals(LyingRuleKind.DAYTIME, run(frames, { bedroomDay }).single().rule)
    }

    @Test
    fun `프레임이 오래 끊겼다 다시 누움이 오면 옛 구간을 잇지 않고 새로 센다`() {
        val frames = scene {
            hold(Doll.STANDING, 2.0)
            move(Doll.BED, 3.0)
            hold(Doll.BED, 100.0)
            gap(120.0)
            hold(Doll.BED, 30.0)
        }
        // 틈 앞 100초 무동작을 잇지 않으므로 틈 뒤 30초로는 2분 기준을 채우지 못한다
        assertTrue(run(frames, { bedroomDay }).isEmpty())
    }

    @Test
    fun `서 있는 사람은 장시간 누움으로 보지 않는다`() {
        val frames = scene { hold(Doll.STANDING, 300.0) }
        assertNull(run(frames, { bedroomDay }).firstOrNull())
    }

    @Test
    fun `이벤트 본문은 contracts LyingDetectedEvent 모양이다`() {
        val found = run(lieFor(150.0), { bedroomDay }).single()
        val event = cloud.carenoteai.detect.api.PendingEvent.lyingDetected(found, "a1b2c3d4e5f6", epochOffsetMs = 0, nowEpochMs = 5L, eventId = "e1")
        val body = JSONObject(event.body)
        assertEquals("LYING_DETECTED", body.getString("type"))
        assertEquals("a1b2c3d4e5f6", body.getString("configVersion"))
        assertEquals("e1", body.getString("eventId"))
        assertTrue(body.getJSONObject("payload").has("clip"))
    }
}
