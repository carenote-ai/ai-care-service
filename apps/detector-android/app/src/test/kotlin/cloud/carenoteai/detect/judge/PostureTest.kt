package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.pose.Landmark
import cloud.carenoteai.detect.pose.PoseFrame
import java.io.File
import kotlin.math.cos
import kotlin.math.sin
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PostureTest {
    private val classifier = PostureClassifier(TEST_RULES)

    private fun frame(doll: Doll, width: Int = 1280, height: Int = 720, confidence: (PoseJoint) -> Float = { 0.95f }) =
        PoseFrame(doll.landmarks(width.toDouble() / height, confidence), width, height, 0)

    private fun classify(frame: PoseFrame) = classifier.classify(BodyMeasure.of(frame, TEST_RULES.minLandmarkConfidence))

    @Test
    fun `관절 순서가 contracts의 POSE_LANDMARKS와 같다`() {
        val source = File(System.getProperty("detector.skeletonContractPath")!!).readText()
        val list = source.substringAfter("POSE_LANDMARKS = [").substringBefore("]")
        assertEquals(Regex("\"(\\w+)\"").findAll(list).map { it.groupValues[1] }.toList(), PoseJoint.entries.map { it.name })
    }

    @Test
    fun `좌표 묶음의 프레임별 자세가 기대값과 같다`() {
        assertEquals(Posture.STANDING, classify(frame(Doll.STANDING)))
        assertEquals(Posture.SITTING, classify(frame(Doll.CHAIR)))
        assertEquals(Posture.LYING, classify(frame(Doll.FLOOR)))
        assertEquals(Posture.LYING, classify(frame(Doll.BED)))
        assertEquals(Posture.UNKNOWN, classify(PoseFrame(emptyList(), 1280, 720, 0)))

        // 이어지는 좌표 묶음: 다수결은 자세가 바뀐 뒤 0.5초 안에 따라옵니다.
        val judged = judge(scene { hold(Doll.STANDING, 3.0); hold(Doll.CHAIR, 3.0); hold(Doll.BED, 3.0); nobody(3.0) }).frames
        val expected = listOf(Posture.STANDING, Posture.SITTING, Posture.LYING, Posture.UNKNOWN)
        judged.forEachIndexed { i, frame ->
            val section = i / 45
            if (section == 0 || i % 45 >= 8) assertEquals("프레임 $i", expected[section], frame.posture)
        }
    }

    @Test
    fun `몸통 각도의 경계 - 30도 미만만 서 있음, 60도부터 누움`() {
        // 각도를 바로 정하려고 좌표 대신 몸의 위치를 만듭니다.
        fun at(deg: Double) = classifier.classify(
            BodyMeasure(
                shoulder = Point(sin(Math.toRadians(deg)), -cos(Math.toRadians(deg))),
                hip = Point(0.0, 0.0),
                knee = Point(0.0, 0.5),
                ankle = null,
                boxWidth = 2.0,
                boxHeight = 1.0,
            ),
        )
        assertEquals(Posture.STANDING, at(29.9))
        assertEquals(Posture.SITTING, at(30.1))
        assertEquals(Posture.SITTING, at(59.9))
        assertEquals(Posture.LYING, at(60.1))
    }

    @Test
    fun `몸통은 기울었지만 박스가 세로형이면 UNKNOWN`() {
        assertEquals(Posture.UNKNOWN, classify(frame(Doll.BENT)))
    }

    @Test
    fun `어깨나 엉덩이 하나라도 신뢰도가 기준보다 낮으면 UNKNOWN, 기준과 같으면 씀`() {
        listOf(PoseJoint.LEFT_SHOULDER, PoseJoint.RIGHT_SHOULDER, PoseJoint.LEFT_HIP, PoseJoint.RIGHT_HIP).forEach { low ->
            assertEquals(Posture.UNKNOWN, classify(frame(Doll.STANDING) { if (it == low) 0.49f else 0.95f }))
            assertEquals(Posture.STANDING, classify(frame(Doll.STANDING) { if (it == low) 0.5f else 0.95f }))
        }
        // 다른 관절의 신뢰도는 자세를 바꾸지 않습니다.
        assertEquals(Posture.STANDING, classify(frame(Doll.STANDING) { if (it == PoseJoint.LEFT_KNEE) 0.1f else 0.95f }))
    }

    @Test
    fun `화면 비율이 달라도 각도와 자세가 같다`() {
        val tilted = Doll.STANDING.copy(torsoDeg = 50.0)
        listOf(1280 to 720, 720 to 1280, 640 to 480).forEach { (w, h) ->
            assertEquals(50.0, BodyMeasure.of(frame(tilted, w, h), 0.5)!!.torsoDeg, 0.01)
            assertEquals(Posture.SITTING, classify(frame(tilted, w, h)))
            assertEquals(Posture.LYING, classify(frame(Doll.FLOOR, w, h)))
        }
    }

    @Test
    fun `관절 수가 맞지 않거나 영상 크기를 모르면 재지 않는다`() {
        assertNull(BodyMeasure.of(PoseFrame(listOf(Landmark(0.5f, 0.5f, 1f)), 1280, 720, 0), 0.5))
        assertNull(BodyMeasure.of(frame(Doll.STANDING).copy(imageHeight = 0), 0.5))
    }

    @Test
    fun `다수결은 정한 시간만 보고 한 프레임 튄 자세를 버린다`() {
        listOf(15.0, 10.0, 5.0).forEach { fps ->
            val step = (1000 / fps).toLong()
            val vote = PostureVote(0.5)
            repeat(10) { vote.add(it * step, Posture.STANDING) }
            assertEquals("fps=$fps", Posture.STANDING, vote.add(10 * step, Posture.LYING))
        }
        // 0.5초보다 오래된 자세는 세지 않습니다.
        val vote = PostureVote(0.5)
        repeat(10) { vote.add(it * 10L, Posture.STANDING) }
        assertEquals(Posture.LYING, vote.add(591, Posture.LYING))
    }

    @Test
    fun `신체 길이는 서 있을 때의 어깨~발목, 서 있는 모습을 본 적이 없으면 몸통의 2_6배`() {
        val length = BodyLength()
        val sitting = BodyMeasure.of(frame(Doll.CHAIR), 0.5)!!
        val standing = BodyMeasure.of(frame(Doll.STANDING), 0.5)!!
        assertEquals(0.2 * 2.6, length.update(0, sitting, Posture.SITTING)!!, 1e-6)
        assertEquals(0.5, length.update(1_000, standing, Posture.STANDING)!!, 1e-3)
        assertEquals(0.5, length.update(600_000, sitting, Posture.SITTING)!!, 1e-3)
        // 마지막으로 선 지 10분이 지나면 다시 몸통 길이로 잽니다.
        assertEquals(0.2 * 2.6, length.update(601_001, sitting, Posture.SITTING)!!, 1e-6)
    }

    @Test
    fun `발목의 신뢰도가 낮으면 신체 길이에 쓰지 않는다`() {
        val body = BodyMeasure.of(frame(Doll.STANDING) { if (it == PoseJoint.LEFT_ANKLE) 0.1f else 0.95f }, 0.5)!!
        assertEquals(0.2 * 2.6, BodyLength().update(0, body, Posture.STANDING)!!, 1e-6)
    }

    @Test
    fun `활동량 지수는 이동량 합을 3으로 나눠 0~1로 자르고, 이동량은 바로 앞 프레임과 견준다`() {
        assertEquals(0.0, activityIndex(0.0), 0.0)
        assertEquals(0.5, activityIndex(1.5), 1e-9)
        assertEquals(1.0, activityIndex(10.0), 0.0)
        val frames = judge(scene(10.0) { hold(Doll.STANDING, 1.0, jitter = 0.0); hold(Doll.STANDING.copy(hipX = 0.75), 1.0, jitter = 0.0) }).frames
        assertEquals(0.1, frames.sumOf { it.movement }, 1e-3)
        assertEquals(1, frames.count { it.movement > 1e-6 })
    }

    @Test
    fun `링버퍼는 정한 길이만 남긴다`() {
        val buffer = SkeletonRingBuffer(40.0)
        (0..100_000L step 100).forEach { buffer.add(SkeletonFrame(it, Posture.STANDING, emptyList())) }
        assertEquals(60_000L, buffer.last(1_000.0).first().atMs)
        assertEquals(90_000L, buffer.last(10.0).first().atMs)
    }
}
