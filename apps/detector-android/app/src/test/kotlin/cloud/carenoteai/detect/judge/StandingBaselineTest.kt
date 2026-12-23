package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.pose.Landmark
import cloud.carenoteai.detect.pose.PoseFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 하강 기준선: 카메라가 움직이거나 사람이 가까이 왔다 멀어진 뒤에도 낙상 점수가 그대로인지 봅니다(03 F-DET-01 "하강 기준선"). */
class StandingBaselineTest {
    /** 관리자 민감도 '높음' 묶음(config/detection.yaml `fall_sensitivity.presets.high`) */
    private val high = TEST_RULES.copy(
        hipDropWindowSec = 1.0, hipDropRatio = 0.2, torsoChangeWindowSec = 1.5, torsoChangeDeg = 40.0, stillAfterLyingSec = 5.0, stillConfirmSec = 5.0,
    )

    private val moveAtMs = 1_000_000L + 6_000

    /** 앞 6초를 카메라가 다른 자리에 있던 것처럼 [zoom]배로 키우고 [shiftY]만큼 내립니다. */
    private fun movedCamera(frames: List<PoseFrame>, zoom: Float, shiftY: Float = 0f) = frames.map { frame ->
        if (frame.timestampMs >= moveAtMs) return@map frame
        val moved = frame.landmarks.map { Landmark((it.x - 0.5f) * zoom + 0.5f, (it.y - 0.5f) * zoom + 0.5f + shiftY, it.z, it.confidence) }
        PoseFrame(moved, frame.imageWidth, frame.imageHeight, frame.timestampMs)
    }

    private fun fallScene(fallSec: Double) = scene(15.0) { hold(Doll.STANDING, 12.0); move(Doll.FLOOR, fallSec); hold(Doll.FLOOR, 12.0) }

    @Test
    fun `카메라 자리가 바뀌어도 낙상 점수가 같다`() {
        for (fallSec in listOf(0.6, 1.2)) {
            for (zoom in listOf(0.5f, 1f, 2f, 3f, 4f)) {
                for (shiftY in listOf(-0.2f, 0f, 0.2f)) {
                    // 하강 30 + 몸통 25 + 박스 12 + 무동작 15(취침 시간대를 모르므로 시간대 가점 없음)
                    val falls = judge(movedCamera(fallScene(fallSec), zoom, shiftY), high).falls
                    assertEquals("넘어진 시간 $fallSec 배율 $zoom 이동 $shiftY", listOf(82.0), falls.map { it.score })
                }
            }
        }
    }

    @Test
    fun `카메라 자리가 바뀌어도 앉기와 눕기와 숙이기는 낙상이 아니다`() {
        val scenes = mapOf(
            "의자에 앉기" to scene(15.0) { hold(Doll.STANDING, 12.0); move(Doll.CHAIR, 1.0); hold(Doll.CHAIR, 12.0) },
            "앉았다가 침대에 눕기" to scene(15.0) { hold(Doll.STANDING, 9.0); move(Doll.CHAIR, 1.5); hold(Doll.CHAIR, 5.0); move(Doll.BED, 1.5); hold(Doll.BED, 12.0) },
            "허리 숙이기" to scene(15.0) { hold(Doll.STANDING, 12.0); move(Doll.BENT, 1.0); hold(Doll.BENT, 3.0); move(Doll.STANDING, 1.0); hold(Doll.STANDING, 8.0) },
            "쪼그려 앉아 줍기" to scene(15.0) { hold(Doll.STANDING, 12.0); move(Doll.SQUAT, 1.0); hold(Doll.SQUAT, 3.0); move(Doll.STANDING, 1.0); hold(Doll.STANDING, 8.0) },
        )
        for ((name, frames) in scenes) {
            for (zoom in listOf(0.5f, 1f, 3f)) {
                assertTrue("$name 배율 $zoom", judge(movedCamera(frames, zoom), high).falls.isEmpty())
            }
        }
    }

    @Test
    fun `기준선은 곧게 있을 때만 새로 잡고 누운 동안은 그대로 둔다`() {
        val debugs = judge(movedCamera(fallScene(0.6), 3f), high).frames.map { it.debug!! }
        val beforeFall = debugs.last { it.atMs < 1_000_000L + 12_000 }
        assertEquals(0.5, beforeFall.baseline!!.height, 0.02)
        assertEquals(0.8, beforeFall.baseline.footY!!, 0.02)
        assertEquals(0.6, beforeFall.baseline.hipHeightOf(beforeFall.body!!)!!, 0.03)
        val lying = debugs.last()
        assertEquals(beforeFall.baseline.height, lying.baseline!!.height, 0.02)
        assertTrue(lying.baseline.hipHeightOf(lying.body!!)!! < 0.1)
    }

    @Test
    fun `발목이 안 보이면 몸통 길이로 어림하고 기준선은 없다`() {
        val hidden: (PoseJoint) -> Float = { if (it.ordinal >= PoseJoint.LEFT_KNEE.ordinal) 0.1f else 0.95f }
        val debug = judge(scene(15.0) { hold(Doll.STANDING, 3.0, confidence = hidden) }, high).frames.last().debug!!
        assertEquals(0.52, debug.baseline!!.height, 0.02)
        assertEquals(null, debug.baseline.footY)
    }
}
