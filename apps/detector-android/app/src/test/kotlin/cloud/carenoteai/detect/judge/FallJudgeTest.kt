package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.pose.PoseFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FallJudgeTest {
    private val allFps = listOf(30.0, 15.0, 10.0, 5.0)

    private fun assertNoFall(name: String, cancelled: Int? = null, build: SceneBuilder.() -> Unit) = allFps.forEach { fps ->
        val result = judge(scene(fps, build))
        assertEquals("$name fps=$fps", emptyList<Long>(), result.falls.map { it.confirmedAtMs })
        if (cancelled != null) assertEquals("$name 취소 수 fps=$fps", cancelled, result.cancelled)
    }

    private fun assertOneFall(name: String, build: SceneBuilder.() -> Unit): List<FallDetection> = allFps.map { fps ->
        val result = judge(scene(fps, build))
        assertEquals("$name fps=$fps", 1, result.falls.size)
        result.falls.single()
    }

    private fun SceneBuilder.fallDown() {
        hold(Doll.STANDING, 12.0)
        move(Doll.FLOOR, 0.6)
    }

    private val FallDetection.waitedSec: Double get() = (confirmedAtMs - candidateAtMs) / 1000.0

    private fun assertWaited(range: ClosedFloatingPointRange<Double>, fall: FallDetection) = assertTrue("확정까지 ${fall.waitedSec}초", fall.waitedSec in range)

    @Test
    fun `넘어져 움직이지 않으면 30초 무동작 확인 뒤 이벤트가 한 번 나온다`() {
        assertOneFall("낙상") { fallDown(); hold(Doll.FLOOR, 120.0) }.forEach { fall ->
            assertEquals(82.0, fall.score, 0.0)
            assertWaited(30.0..32.0, fall)
            assertTrue(fall.features.stillSec > 30.0)
            assertTrue(fall.features.boxRatioFlipped)
            assertTrue(fall.features.torsoAngleChangeDeg > 60.0 && fall.features.torsoAngleChangeSec <= 1.0)
        }
    }

    @Test
    fun `시연 프로필의 무동작 시간 10초면 10초 뒤 같은 점수로 확정하고 직전 10초 클립이 온전하다`() {
        // 운영 서버 시연 값(#662): `alert.still_confirm_sec`·`fall.still_after_lying_sec` 10초. 링버퍼는 clip_before_sec + 10초 = 20초입니다.
        val demoRules = TEST_RULES.copy(stillConfirmSec = 10.0, stillAfterLyingSec = 10.0)
        allFps.forEach { fps ->
            val frames = scene(fps) { fallDown(); hold(Doll.FLOOR, 60.0) }
            val fall = judge(frames, demoRules).falls.single()
            assertEquals("fps=$fps", 82.0, fall.score, 0.0)
            assertWaited(10.0..12.0, fall)
            assertTrue(fall.features.stillSec > 10.0)
            val clipSec = (fall.clip.last().atMs - fall.clip.first().atMs) / 1000.0
            assertTrue("클립 길이 $clipSec 초 fps=$fps", clipSec in 9.5..10.0)
            assertTrue("클립이 후보 전 낙상 장면을 담음 fps=$fps", fall.clip.first().atMs < fall.candidateAtMs)
        }
        assertEquals(emptyList<FallDetection>(), judge(scene(15.0) { fallDown(); hold(Doll.FLOOR, 9.0); move(Doll.STANDING, 1.0); hold(Doll.STANDING, 30.0) }, demoRules).falls)
    }

    @Test
    fun `클립 뒤 길이를 주면 넘어진 때 앞 5초부터 뒤 5초까지 담는다(#785)`() {
        val rules = TEST_RULES.copy(clipBeforeSec = 5.0, stillConfirmSec = 10.0, stillAfterLyingSec = 10.0)
        allFps.forEach { fps ->
            val frames = scene(fps) { fallDown(); hold(Doll.FLOOR, 60.0) }
            // 뒤 길이가 0이면(옛 동작) 클립은 넘어진 때(서 있지 않은 자세가 된 때)에 끝납니다. 그때를 기준으로 견줍니다.
            val downAtMs = judge(frames, rules).falls.single().clip.last().atMs
            val fall = judge(frames, rules.copy(clipAfterSec = 5.0)).falls.single()
            val beforeSec = (downAtMs - fall.clip.first().atMs) / 1000.0
            val afterSec = (fall.clip.last().atMs - downAtMs) / 1000.0
            assertTrue("앞 $beforeSec 초 fps=$fps", beforeSec in 4.5..5.0)
            assertTrue("뒤 $afterSec 초 fps=$fps", afterSec in 4.5..5.0)
            assertTrue("넘어지는 장면을 담음 fps=$fps", fall.clip.first().atMs < fall.candidateAtMs)
            assertTrue("마지막 자세가 선 자세가 아님 fps=$fps", fall.clip.last().posture != Posture.STANDING)
            // 확정은 클립 뒤 길이를 기다리지 않습니다.
            assertWaited(10.0..12.0, fall)
        }
    }

    @Test
    fun `클립 뒤 길이보다 먼저 확정되면 확정 때까지만 담는다(#785)`() {
        val rules = TEST_RULES.copy(clipBeforeSec = 5.0, clipAfterSec = 30.0, stillConfirmSec = 10.0, stillAfterLyingSec = 10.0)
        val fall = judge(scene(15.0) { fallDown(); hold(Doll.FLOOR, 60.0) }, rules).falls.single()
        assertEquals(fall.confirmedAtMs, fall.clip.last().atMs)
        assertWaited(10.0..12.0, fall)
    }

    @Test
    fun `사람이 안 보이다가 넘어져도 뒤 길이는 넘어진 때부터 센다(#785)`() {
        val rules = TEST_RULES.copy(clipBeforeSec = 5.0, clipAfterSec = 5.0, stillConfirmSec = 10.0, stillAfterLyingSec = 10.0)
        val fall = judge(scene(15.0) { nobody(3.0); fallDown(); hold(Doll.FLOOR, 60.0) }, rules).falls.single()
        val downAtMs = fall.clip.first { it.posture != Posture.STANDING && it.posture != Posture.UNKNOWN }.atMs
        assertTrue("뒤 ${(fall.clip.last().atMs - downAtMs) / 1000.0} 초", fall.clip.last().atMs - downAtMs >= 4_500)
        assertTrue(fall.clip.last().posture != Posture.STANDING && fall.clip.last().posture != Posture.UNKNOWN)
    }

    @Test
    fun `29초만 누워 있다가 일어나면 이벤트가 없고 취소로 센다`() =
        assertNoFall("29초", cancelled = 1) { fallDown(); hold(Doll.FLOOR, 29.0); move(Doll.STANDING, 1.0); hold(Doll.STANDING, 60.0) }

    @Test
    fun `넘어진 뒤 10초 안에 일어나면 이벤트가 없다`() {
        listOf(2.0, 5.0, 9.0).forEach { lying ->
            assertNoFall("$lying 초", cancelled = 1) { fallDown(); hold(Doll.FLOOR, lying); move(Doll.STANDING, 1.0); hold(Doll.STANDING, 60.0) }
        }
        assertNoFall("일어나 앉음", cancelled = 1) { fallDown(); hold(Doll.FLOOR, 5.0); move(Doll.CHAIR, 1.0); hold(Doll.CHAIR, 60.0) }
    }

    @Test
    fun `앉기, 침대에 눕기, 물건 줍기에서는 이벤트가 없다`() {
        assertNoFall("앉기", 0) { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 0.8); hold(Doll.CHAIR, 60.0) }
        assertNoFall("침대에 눕기", 0) { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 1.2); hold(Doll.CHAIR, 2.0); move(Doll.BED, 2.0); hold(Doll.BED, 90.0) }
        assertNoFall("앉자마자 빨리 눕기", 0) { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 1.2); move(Doll.BED, 0.8); hold(Doll.BED, 90.0) }
        assertNoFall("물건 줍기", 0) { hold(Doll.STANDING, 5.0); move(Doll.BENT, 0.8); hold(Doll.BENT, 2.0); move(Doll.STANDING, 0.8); hold(Doll.STANDING, 40.0) }
        assertNoFall("쪼그려 앉아 물건 줍기") { hold(Doll.STANDING, 5.0); move(Doll.SQUAT, 0.6); hold(Doll.SQUAT, 8.0); move(Doll.STANDING, 1.0); hold(Doll.STANDING, 40.0) }
        assertNoFall("바닥에 천천히 눕기", 0) { hold(Doll.STANDING, 5.0); move(Doll.FLOOR, 4.0); hold(Doll.FLOOR, 90.0) }
    }

    @Test
    fun `같은 입력을 두 번 넣으면 점수와 특징값, 좌표가 같다`() {
        val frames = scene { fallDown(); hold(Doll.FLOOR, 40.0) }
        val (first, second) = List(2) { judge(frames).falls.single() }
        assertEquals(first, second)
        assertEquals(first.toPayload(0).toString(), second.toPayload(0).toString())
    }

    @Test
    fun `fps가 달라도 하강 속도가 거의 같다`() {
        val speeds = assertOneFall("fps") { hold(Doll.STANDING, 12.0, jitter = 0.0); move(Doll.FLOOR, 0.6); hold(Doll.FLOOR, 40.0, jitter = 0.0) }
            .map { it.features.hipDropSpeed }
        assertTrue("$speeds", speeds.max() - speeds.min() < 0.1)
    }

    @Test
    fun `확인 중 fps가 10, 5로 내려가도 30초를 시각으로 센다`() {
        val frames = scene { fallDown(); hold(Doll.FLOOR, 10.0) }.toMutableList()
        listOf(10.0, 5.0).forEach { fps ->
            frames += SceneBuilder(fps, startMs = frames.last().timestampMs + 200).apply { hold(Doll.FLOOR, 15.0) }.frames
        }
        assertWaited(30.0..32.0, judge(frames).falls.single())
    }

    @Test
    fun `움직이면 처음부터 다시 세고, 멈춘 뒤 30초에 확정한다`() {
        val rolled = Doll.FLOOR.copy(hipX = 0.9)
        assertOneFall("뒤척임") { fallDown(); hold(Doll.FLOOR, 20.0); move(rolled, 1.0); hold(rolled, 60.0) }.forEach { assertWaited(50.0..53.0, it) }
        assertNoFall("계속 움직임") { fallDown(); repeat(40) { move(if (it % 2 == 0) rolled else Doll.FLOOR, 2.0) } }
    }

    @Test
    fun `5초가 안 되게 앉았다 다시 누우면 취소하지 않고 다시 센다`() {
        val sitOnFloor = Doll.CHAIR.copy(hipX = 0.8, hipY = 0.78)
        assertOneFall("잠깐 앉음") {
            fallDown(); hold(Doll.FLOOR, 5.0)
            move(sitOnFloor, 1.0); hold(sitOnFloor, 2.0); move(Doll.FLOOR, 1.5); hold(Doll.FLOOR, 60.0)
        }.forEach { assertWaited(38.0..42.0, it) }
    }

    @Test
    fun `일어났다가 다시 넘어지면 나중 낙상으로 한 번 나온다`() {
        assertOneFall("두 번 넘어짐") {
            fallDown(); hold(Doll.FLOOR, 3.0)
            move(Doll.STANDING, 1.0); hold(Doll.STANDING, 2.0); move(Doll.FLOOR, 0.6); hold(Doll.FLOOR, 60.0)
        }.forEach { assertWaited(30.0..32.0, it) }
    }

    @Test
    fun `넘어지는 순간 사람을 놓치거나 프레임이 빠져도 잡는다`() {
        assertOneFall("놓침") { hold(Doll.STANDING, 12.0); nobody(0.4); hold(Doll.FLOOR, 60.0) }
        assertOneFall("프레임 없음") { hold(Doll.STANDING, 12.0); gap(0.2); hold(Doll.FLOOR, 60.0) }
    }

    @Test
    fun `확인 중 사람을 잠깐 놓쳐도 같은 자리에 누워 있으면 이어서 센다`() {
        assertOneFall("3초 놓침") { fallDown(); hold(Doll.FLOOR, 10.0); nobody(3.0); hold(Doll.FLOOR, 60.0) }.forEach { assertWaited(30.0..32.0, it) }
        assertOneFall("신뢰도 낮음") { fallDown(); hold(Doll.FLOOR, 10.0); hold(Doll.FLOOR, 3.0) { 0.1f }; hold(Doll.FLOOR, 60.0) }
            .forEach { assertWaited(30.0..32.0, it) }
        assertOneFall("프레임 없음 35초") { fallDown(); hold(Doll.FLOOR, 10.0); gap(35.0); hold(Doll.FLOOR, 60.0) }
    }

    @Test
    fun `오래 보이지 않다가 다른 자리에 누워 있으면 앞의 후보를 버린다`() {
        assertNoFall("화면 밖으로 나감") {
            fallDown(); hold(Doll.FLOOR, 3.0); move(Doll.STANDING, 1.0); hold(Doll.STANDING, 1.0)
            nobody(600.0)
            hold(Doll.BED, 90.0)
        }
        assertNoFall("사람이 계속 안 보임") { fallDown(); nobody(120.0) }
    }

    @Test
    fun `누워 있는 사람의 좌표가 한순간 튀어도 낙상이 아니다`() {
        assertNoFall("튄 좌표", 0) {
            hold(Doll.BED, 20.0)
            repeat(5) { hold(Doll.STANDING.copy(hipY = 0.3), 0.07); hold(Doll.BED, 40.0) }
        }
        assertOneFall("확인 중 튐") { fallDown(); hold(Doll.FLOOR, 15.0); hold(Doll.STANDING, 0.07); hold(Doll.FLOOR, 60.0) }.forEach { assertWaited(30.0..32.0, it) }
    }

    private val leftSide = PoseJoint.entries.filter { it.name.startsWith("LEFT") }.toSet()
    private val rightSide = PoseJoint.entries.filter { it.name.startsWith("RIGHT") }.toSet()

    /** 여러 가려짐을 차례로 되풀이합니다. 어깨·엉덩이 너비의 절반이 신체 길이의 6%라, 기준점을 섞으면 무동작 기준 5%를 넘는 인형입니다. */
    private fun SceneBuilder.flicker(doll: Doll, sec: Double, every: Double, vararg hidden: Set<PoseJoint>) {
        repeat(Math.round(sec / every).toInt()) { i -> hold(doll, every, confidence = hide(hidden[i % hidden.size])) }
    }

    private fun hide(joints: Set<PoseJoint>): (PoseJoint) -> Float = { if (it in joints) 0.1f else 0.95f }

    private val flickers = listOf(
        arrayOf(emptySet(), leftSide),
        arrayOf(emptySet(), leftSide, emptySet(), rightSide),
        arrayOf(leftSide, rightSide), // 같은 관절이 한 번도 이어서 보이지 않음
        arrayOf(setOf(PoseJoint.LEFT_SHOULDER), setOf(PoseJoint.RIGHT_HIP), setOf(PoseJoint.LEFT_SHOULDER, PoseJoint.RIGHT_HIP)),
    )

    @Test
    fun `누워 있거나 서거나 앉은 사람의 한쪽이 가려졌다 보였다 해도 후보가 생기지 않고 움직인 것으로 보지 않는다`() {
        listOf(0.2, 1.0, 3.0).forEach { every ->
            flickers.forEach { hidden ->
                listOf(Doll.BED, Doll.STANDING, Doll.CHAIR).forEach { doll ->
                    val result = judge(scene { hold(doll, 2.0, jitter = 0.0); repeat(90) { hold(doll, every, jitter = 0.0, confidence = hide(hidden[it % hidden.size])) } })
                    assertEquals(0, result.falls.size)
                    assertEquals(0, result.cancelled)
                    assertEquals(0.0, result.frames.sumOf { it.movement }, 1e-3)
                }
            }
        }
    }

    @Test
    fun `무동작 확인 중 한쪽이 가려졌다 보였다 해도 30초가 끊기지 않는다`() {
        listOf(0.2, 1.0, 3.0).forEach { every ->
            flickers.forEach { hidden ->
                assertOneFall("$every 초마다") { fallDown(); flicker(Doll.FLOOR, 60.0, every, *hidden) }.forEach { assertWaited(30.0..32.0, it) }
            }
        }
    }

    @Test
    fun `가려졌다 보였다 하는 중에도 실제로 움직이면 다시 센다`() {
        val rolled = Doll.FLOOR.copy(hipX = 0.9)
        assertOneFall("움직임") { fallDown(); flicker(Doll.FLOOR, 20.0, 1.0, emptySet(), leftSide); flicker(rolled, 60.0, 1.0, emptySet(), leftSide) }
            .forEach { assertWaited(49.0..53.0, it) }
    }

    @Test
    fun `옆으로 넘어지며 한쪽이 가려져도, 처음부터 한쪽만 보여도 낙상을 잡는다`() {
        listOf(leftSide, rightSide).forEach { hidden ->
            assertOneFall("누운 뒤 가려짐") { fallDown(); hold(Doll.FLOOR, 60.0, confidence = hide(hidden)) }.forEach { assertEquals(82.0, it.score, 0.0) }
            assertOneFall("넘어지는 중 가려짐") {
                hold(Doll.STANDING, 12.0); move(Doll.STANDING.mix(Doll.FLOOR, 0.5), 0.3)
                move(Doll.FLOOR, 0.3, confidence = hide(hidden)); hold(Doll.FLOOR, 60.0, confidence = hide(hidden))
            }.forEach { assertEquals(82.0, it.score, 0.0) }
            assertOneFall("처음부터 한쪽") {
                hold(Doll.STANDING, 12.0, confidence = hide(hidden)); move(Doll.FLOOR, 0.6, confidence = hide(hidden)); hold(Doll.FLOOR, 60.0, confidence = hide(hidden))
            }.forEach { assertEquals(82.0, it.score, 0.0) }
        }
    }

    @Test
    fun `한쪽만 보이다 넘어지며 바로 반대쪽만 보여도 낙상을 잡는다`() {
        listOf(15.0, 5.0).forEach { fps ->
            listOf(leftSide to rightSide, rightSide to leftSide).forEach { (before, after) ->
                val result = judge(
                    scene(fps) {
                        hold(Doll.STANDING, 12.0, confidence = hide(before))
                        move(Doll.STANDING.mix(Doll.FLOOR, 0.5), 0.3, confidence = hide(before))
                        move(Doll.FLOOR, 0.3, confidence = hide(after))
                        hold(Doll.FLOOR, 60.0, confidence = hide(after))
                    },
                )
                assertEquals("fps=$fps", 1, result.falls.size)
                assertWaited(30.0..32.0, result.falls.single())
            }
        }
    }

    @Test
    fun `한쪽이 가려진 채 앉거나 침대에 누우면 낙상이 아니다`() {
        listOf(leftSide, rightSide).forEach { hidden ->
            assertNoFall("앉으며 가려짐", 0) { hold(Doll.STANDING, 5.0); move(Doll.CHAIR, 0.8, confidence = hide(hidden)); hold(Doll.CHAIR, 60.0, confidence = hide(hidden)) }
            assertNoFall("가려진 채 눕기", 0) {
                hold(Doll.STANDING, 5.0, confidence = hide(hidden)); move(Doll.CHAIR, 1.2, confidence = hide(hidden)); hold(Doll.CHAIR, 2.0)
                move(Doll.BED, 2.0, confidence = hide(hidden)); hold(Doll.BED, 60.0, confidence = hide(hidden))
            }
        }
    }

    @Test
    fun `오래 보이지 않다가 다른 쪽만 보이면 같은 자리인지 알 수 없어 앞의 후보를 버린다`() =
        assertNoFall("반대쪽만 보임") { fallDown(); hold(Doll.FLOOR, 10.0, confidence = hide(leftSide)); nobody(600.0); hold(Doll.BED, 60.0, confidence = hide(rightSide)) }

    @Test
    fun `임계값이 비어 있거나 점수가 모자라면 이벤트가 없다`() {
        val frames = scene { fallDown(); hold(Doll.FLOOR, 120.0) }
        assertEquals(0, judge(frames, TEST_RULES.copy(scoreThreshold = null)).falls.size)
        assertEquals(0, judge(frames, TEST_RULES.copy(scoreThreshold = 83.0)).falls.size)
        assertEquals(1, judge(frames, TEST_RULES.copy(scoreThreshold = 82.0)).falls.size)
        // 취소는 일어난 때만 셉니다.
        assertEquals(0, judge(frames, TEST_RULES.copy(scoreThreshold = null)).cancelled)
    }

    @Test
    fun `클립은 넘어지는 동작을 담은 10초이고 서버의 좌표 검사 조건을 지킨다`() {
        assertOneFall("클립") { hold(Doll.STANDING, 20.0); move(Doll.FLOOR, 0.6); hold(Doll.FLOOR, 60.0) }.forEach { fall ->
            assertTrue(fall.clip.last().atMs - fall.clip.first().atMs in 9_700L..10_000L)
            assertTrue(fall.clip.last().posture != Posture.STANDING)
            assertTrue(fall.clip.any { it.posture == Posture.STANDING })
            assertTrue(fall.clip.last().atMs - fall.candidateAtMs in 0L..600L)
            val clip = fall.toPayload(0).getJSONObject("clip")
            assertTrue(clip.getJSONArray("frames").length() >= clip.getDouble("fps") * 10 / 2)
        }
    }

    @Test
    fun `방에 막 들어와 넘어져도 사람이 없던 프레임까지 담아 형식을 지킨다`() {
        val fall = judge(scene { nobody(20.0); hold(Doll.STANDING, 2.0); move(Doll.FLOOR, 0.6); hold(Doll.FLOOR, 60.0) }).falls.single()
        val clip = fall.toPayload(0).getJSONObject("clip")
        val first = clip.getJSONArray("frames").getJSONObject(0)
        assertEquals("UNKNOWN", first.getString("posture"))
        assertEquals(PoseJoint.entries.size, first.getJSONArray("lm").length())
        assertEquals("[0,0,0,0]", first.getJSONArray("lm").getJSONArray(0).toString())
        assertTrue(clip.getJSONArray("frames").length() >= clip.getDouble("fps") * 10 / 2)
    }

    @Test
    fun `시각이 되돌아간 프레임은 버린다`() {
        val judge = FallJudge(TEST_RULES)
        val frame = PoseFrame(emptyList(), 1280, 720, 1_000)
        assertNotNull(judge.onFrame(frame))
        assertNull(judge.onFrame(frame))
        assertNull(judge.onFrame(frame.copy(timestampMs = 999)))
    }

    @Test
    fun `화면에 보일 지금 점수는 서 있으면 0이고 넘어지면 바로 오르며 확정 프레임에서는 확정 점수와 같다`() {
        val frames = judge(scene(15.0) { fallDown(); hold(Doll.FLOOR, 60.0) }).frames
        val confirmed = frames.single { it.fall != null }
        val candidateAtMs = confirmed.fall!!.candidateAtMs
        assertTrue(frames.filter { it.atMs < candidateAtMs - 1_000 }.all { it.debug!!.score == 0.0 })
        // 무동작 가중치 15를 빼고 82 - 15
        assertEquals(67.0, frames.first { it.atMs >= candidateAtMs + 5_000 }.debug!!.score, 0.0)
        assertEquals(confirmed.fall!!.score, confirmed.debug!!.score, 0.0)
    }

    @Test
    fun `점수 상세는 붙은 항목과 붙지 않은 항목을 나눠 보인다`() {
        // 엉덩이는 그대로 두고 몸통만 눕힘: 하강 점수가 붙지 않아 후보가 되지 않습니다.
        val lyingInPlace = Doll.FLOOR.copy(hipX = Doll.STANDING.hipX, hipY = Doll.STANDING.hipY)
        val debugs = judge(scene(15.0) { hold(Doll.STANDING, 12.0); move(lyingInPlace, 0.6); hold(lyingInPlace, 10.0) }).frames.map { it.debug!! }
        val peak = FallPeak(20_000)
        val best = debugs.map(peak::add).last()
        assertEquals(FallScoreParts(hipDrop = 0.0, torsoChange = 25.0, boxFlip = 12.0, still = 0.0, timeContext = 0.0), best.parts)
        assertEquals(37.0, best.score, 0.0)
        assertTrue(!best.hasCandidate && best.features.hipDropSpeed <= best.hipDropLimit)
        assertEquals(0.0, debugs.last().score, 0.0)
        assertEquals(SeenJoints(shoulder = true, hip = true, knee = true, ankle = true), best.joints)
        assertEquals(0.5, debugs.last().baseline!!.height, 0.02)
    }

    @Test
    fun `최고 점수는 정한 시간이 지나면 버린다`() {
        val debugs = judge(scene(15.0) { fallDown(); hold(Doll.FLOOR, 60.0) }).frames.map { it.debug!! }
        val top = debugs.maxBy { it.score }
        val peak = FallPeak(1_000)
        peak.add(top)
        assertEquals(top.score, peak.add(debugs.first().copy(atMs = top.atMs + 1_000)).score, 0.0)
        assertEquals(0.0, peak.add(debugs.first().copy(atMs = top.atMs + 1_001)).score, 0.0)
    }
}
