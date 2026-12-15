package cloud.carenoteai.detect.judge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** `fall.require_lying`(03 F-DET-02 "누움 조건", #675). `true`는 지금 동작이고, `false`는 앉은 자세로도 무동작을 확인합니다. */
class FallJudgeRequireLyingTest {
    private val allFps = listOf(30.0, 15.0, 10.0, 5.0)

    /** 관리자 민감도 '시연(앉아도 감지)'(`sit`)와 같은 값. contracts settings.test.ts의 `sit` 묶음, config/detection.yaml 가중치·임계값 70 */
    private val sitRules = TEST_RULES.copy(
        hipDropWindowSec = 1.0,
        hipDropRatio = 0.2,
        torsoChangeWindowSec = 1.5,
        torsoChangeDeg = 40.0,
        stillAfterLyingSec = 5.0,
        stillConfirmSec = 5.0,
        requireLying = false,
    )

    /** 엉덩이가 바닥에 털썩 떨어지고 상체가 뒤로 기운 채 앉은 자세. 몸통 45°라 `LYING`(60° 이상)이 아니고 `SITTING`입니다. */
    private val floorSit = Doll(hipX = 0.8, hipY = 0.78, torsoDeg = 45.0, thighDeg = 90.0, shinDeg = 90.0)

    private fun SceneBuilder.sitDown() {
        hold(Doll.STANDING, 12.0)
        move(floorSit, 0.6)
    }

    private fun SceneBuilder.fallDown() {
        hold(Doll.STANDING, 12.0)
        move(Doll.FLOOR, 0.6)
    }

    private val FallDetection.waitedSec: Double get() = (confirmedAtMs - candidateAtMs) / 1000.0

    @Test
    fun `requireLying이 true면 앉은 채 털썩 주저앉아도 지금처럼 확정하지 않는다`() = allFps.forEach { fps ->
        val frames = scene(fps) { sitDown(); hold(floorSit, 120.0) }
        // 시험 값(몸통 60°)에서는 45° 앉음이 후보도 되지 않습니다.
        val result = judge(frames, TEST_RULES)
        assertEquals("fps=$fps", 0, result.falls.size)
        assertEquals("fps=$fps", 0, result.cancelled)
        // 시연 묶음 값(몸통 40°)이면 후보는 되지만, 누움 조건을 보면 앉음이 5초 이어질 때 지금처럼 취소합니다.
        val withSitValues = judge(frames, sitRules.copy(requireLying = true))
        assertEquals("fps=$fps", 0, withSitValues.falls.size)
        assertEquals("fps=$fps", 1, withSitValues.cancelled)
    }

    @Test
    fun `requireLying이 false면 하강과 몸통 변화 뒤 앉은 채 움직이지 않으면 확정한다`() = allFps.forEach { fps ->
        val frames = scene(fps) { sitDown(); hold(floorSit, 60.0) }
        val demo = judge(frames, sitRules)
        val fall = demo.falls.single()
        // 합성 인형 측정값: 하강 30 + 몸통 변화 25 + 박스 전환 12(다리를 앞으로 뻗어 가로형) + 무동작 15 = 82. 박스가 그대로여도 70으로 임계값 70 이상입니다.
        assertEquals("fps=$fps 점수", 82.0, fall.score, 0.0)
        assertTrue(fall.score >= checkNotNull(sitRules.scoreThreshold))
        assertTrue("fps=$fps 확정까지 ${fall.waitedSec}초", fall.waitedSec in 5.0..7.0)
        assertTrue(fall.features.stillSec > 5.0)
        assertEquals(0, demo.cancelled)
        assertTrue("클립 마지막이 서 있음이 아님", fall.clip.last().posture != Posture.STANDING)

        // 무동작 30초 값에서도 앉음이 5초를 넘어도 취소하지 않고 30초 뒤 확정합니다.
        val slow = judge(frames, TEST_RULES.copy(requireLying = false, hipDropRatio = 0.2, hipDropWindowSec = 1.0, torsoChangeDeg = 40.0, torsoChangeWindowSec = 1.5))
        assertTrue("fps=$fps 확정까지 ${slow.falls.single().waitedSec}초", slow.falls.single().waitedSec in 30.0..32.0)
    }

    @Test
    fun `requireLying이 false여도 일어나 서 있으면 지금처럼 취소한다`() = allFps.forEach { fps ->
        val result = judge(scene(fps) { sitDown(); hold(floorSit, 2.0); move(Doll.STANDING, 1.0); hold(Doll.STANDING, 60.0) }, sitRules)
        assertEquals("fps=$fps", 0, result.falls.size)
        assertEquals("fps=$fps", 1, result.cancelled)
    }

    @Test
    fun `requireLying이 false여도 앉은 채 움직이면 다시 센다`() = allFps.forEach { fps ->
        val leaned = floorSit.copy(hipX = 0.9)
        val result = judge(scene(fps) { sitDown(); repeat(20) { move(if (it % 2 == 0) leaned else floorSit, 2.0) } }, sitRules)
        assertEquals("fps=$fps", 0, result.falls.size)
    }

    @Test
    fun `requireLying이 false여도 누운 낙상은 같은 점수와 특징값으로 확정한다`() = allFps.forEach { fps ->
        val frames = scene(fps) { fallDown(); hold(Doll.FLOOR, 120.0) }
        val lying = judge(frames, TEST_RULES).falls.single()
        val notRequired = judge(frames, TEST_RULES.copy(requireLying = false)).falls.single()
        assertEquals("fps=$fps", lying.candidateAtMs, notRequired.candidateAtMs)
        assertEquals("fps=$fps", lying.score, notRequired.score, 0.0)
        assertEquals("fps=$fps", lying.features, notRequired.features)
        // 넘어지는 중의 앉음 프레임부터 무동작을 보기 시작해, 확정 시각은 1초 안쪽으로 늦을 수 있습니다(30fps에서 0.43초).
        assertTrue("fps=$fps 확정까지 ${notRequired.waitedSec}초", notRequired.waitedSec in 30.0..32.0)
    }

    @Test
    fun `requireLying이 false면 하강·몸통 변화 없이 천천히 앉아도 무동작 기준 시간 뒤 한 번 확정한다`() = allFps.forEach { fps ->
        listOf<Pair<String, SceneBuilder.() -> Unit>>(
            "의자에 천천히 앉기" to { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 3.0); hold(Doll.CHAIR, 60.0) },
            "바닥에 천천히 앉기" to { hold(Doll.STANDING, 5.0); move(floorSit, 4.0); hold(floorSit, 60.0) },
            "바닥에 천천히 눕기" to { hold(Doll.STANDING, 5.0); move(Doll.FLOOR, 4.0); hold(Doll.FLOOR, 90.0) },
        ).forEach { (name, build) ->
            val result = judge(scene(fps, build), sitRules)
            // 같은 자세가 이어져도 한 번만 나옵니다.
            val fall = result.falls.singleOrNull() ?: throw AssertionError("$name fps=$fps 확정 ${result.falls.size}번")
            // 자세가 바뀌는 동안은 움직임이라 무동작은 자세가 멈춘 뒤부터 셉니다. 천천히 앉으면 그만큼 늦습니다.
            assertTrue("$name fps=$fps 확정까지 ${fall.waitedSec}초", fall.waitedSec in 5.0..8.0)
            assertTrue("$name fps=$fps 점수 ${fall.score}는 임계값보다 낮아도 확정", fall.score < checkNotNull(sitRules.scoreThreshold))
            assertTrue("$name 클립 마지막이 서 있음이 아님", fall.clip.last().posture != Posture.STANDING)
            assertEquals("$name fps=$fps", 0, result.cancelled)
        }
    }

    @Test
    fun `requireLying이 false여도 무동작 기준 시간 전에 움직이거나 일어나면 확정하지 않는다`() = allFps.forEach { fps ->
        val leaned = Doll.CHAIR.copy(hipX = Doll.CHAIR.hipX + 0.1)
        listOf<Pair<String, SceneBuilder.() -> Unit>>(
            "앉은 채 2초마다 움직임" to { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 3.0); repeat(30) { move(if (it % 2 == 0) leaned else Doll.CHAIR, 2.0) } },
            "3초 앉았다 일어남" to { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 1.0); hold(Doll.CHAIR, 2.0); move(Doll.STANDING, 1.0); hold(Doll.STANDING, 40.0) },
            "물건 줍기" to { hold(Doll.STANDING, 5.0); move(Doll.BENT, 0.8); hold(Doll.BENT, 2.0); move(Doll.STANDING, 0.8); hold(Doll.STANDING, 40.0) },
        ).forEach { (name, build) ->
            val result = judge(scene(fps, build), sitRules)
            assertEquals("$name fps=$fps", 0, result.falls.size)
            // 자세만 본 후보는 넘어지는 동작이 없었으므로 취소 수에 세지 않습니다.
            assertEquals("$name fps=$fps", 0, result.cancelled)
        }
    }

    @Test
    fun `requireLying이 false면 확정 뒤 일어섰다가 다시 앉아야 다음 낙상을 확정한다`() = allFps.forEach { fps ->
        val frames = scene(fps) {
            hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 3.0); hold(Doll.CHAIR, 30.0)
            move(Doll.STANDING, 1.0); hold(Doll.STANDING, 10.0)
            move(Doll.CHAIR, 3.0); hold(Doll.CHAIR, 30.0)
        }
        assertEquals("fps=$fps", 2, judge(frames, sitRules).falls.size)
        // 일어선 시간이 `alert.recovery_hold_sec`보다 짧으면 같은 낙상이 이어진 것으로 보고 다시 내지 않습니다.
        val brief = scene(fps) {
            hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 3.0); hold(Doll.CHAIR, 30.0)
            move(Doll.STANDING, 0.5); move(Doll.CHAIR, 0.5); hold(Doll.CHAIR, 30.0)
        }
        assertEquals("fps=$fps", 1, judge(brief, sitRules.copy(recoveryHoldSec = 5.0)).falls.size)
    }

    @Test
    fun `requireLying이 true면 하강 없이 앉거나 천천히 누워도 지금처럼 후보가 생기지 않는다`() = allFps.forEach { fps ->
        listOf<Pair<String, SceneBuilder.() -> Unit>>(
            "앉기" to { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 0.8); hold(Doll.CHAIR, 60.0) },
            // 아래 둘은 시연 묶음에서 확정하는 입력과 같습니다.
            "의자에 천천히 앉기" to { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 3.0); hold(Doll.CHAIR, 60.0) },
            "바닥에 천천히 앉기" to { hold(Doll.STANDING, 5.0); move(floorSit, 4.0); hold(floorSit, 60.0) },
            "침대에 눕기" to { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 1.2); hold(Doll.CHAIR, 2.0); move(Doll.BED, 2.0); hold(Doll.BED, 90.0) },
            "바닥에 천천히 눕기" to { hold(Doll.STANDING, 5.0); move(Doll.FLOOR, 4.0); hold(Doll.FLOOR, 90.0) },
        ).forEach { (name, build) ->
            val result = judge(scene(fps, build), sitRules.copy(requireLying = true))
            assertEquals("$name fps=$fps", 0, result.falls.size)
            assertEquals("$name fps=$fps", 0, result.cancelled)
        }
    }
}
