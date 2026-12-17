package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.pose.Landmark
import cloud.carenoteai.detect.pose.PoseFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 이슈 #661 할 일 3번: 감지 서비스 → `DT-040` 스켈레톤 보기 전달. 가장 최근 값 하나만 두고, 화면이 없으면 아무것도 하지 않습니다. */
class SkeletonPreviewTest {
    private val person = listOf(Landmark(0.5f, 0.5f, 0f, 0.9f))

    private fun frame(atMs: Long, landmarks: List<Landmark> = person) = PoseFrame(landmarks, 640, 480, atMs)

    @Test
    fun `화면이 붙지 않았으면 값을 만들지도 알리지도 않는다`() {
        val preview = SkeletonPreview(1_000)
        assertFalse(preview.offer(frame(0), Posture.STANDING, 0))
        assertNull(preview.take())
    }

    @Test
    fun `여러 프레임이 와도 쌓지 않고 가장 최근 값 하나만 남기며 알림은 꺼내기 전까지 한 번만 보낸다`() {
        val preview = SkeletonPreview(1_000)
        var notified = 0
        preview.attach { notified++ }

        repeat(5) { i -> assertTrue(preview.offer(frame(i * 100L), Posture.SITTING, i * 100L)) }
        assertEquals(1, notified)
        assertEquals(400L, preview.take()?.frame?.timestampMs)
        assertNull(preview.take())

        preview.offer(frame(500), Posture.LYING, 500)
        assertEquals(2, notified)
        assertEquals(Posture.LYING, preview.take()?.posture)
    }

    @Test
    fun `떼면 남은 값을 버리고 그 뒤 프레임은 전달하지 않는다`() {
        val preview = SkeletonPreview(1_000)
        var notified = 0
        preview.attach { notified++ }
        preview.offer(frame(0), Posture.STANDING, 0)

        preview.detach()
        assertNull(preview.take())
        assertFalse(preview.offer(frame(100), Posture.STANDING, 100))
        assertNull(preview.take())
        assertEquals(1, notified)
    }

    @Test
    fun `사람 감지 여부는 관절이 있는지로 정한다`() {
        val preview = SkeletonPreview(1_000)
        preview.attach { }
        preview.offer(frame(0, emptyList()), Posture.UNKNOWN, 0)
        assertFalse(preview.take()!!.isPersonDetected)
        preview.offer(frame(100), Posture.STANDING, 100)
        assertTrue(preview.take()!!.isPersonDetected)
    }

    @Test
    fun `추론 fps는 최근 1초 안에 들어온 프레임 수이고 첫 1초가 차기 전에는 측정 중(null)이다`() {
        val meter = FpsMeter(1_000)
        // 15fps로 2초
        val fps = (0 until 30).map { meter.add(it * 1_000L / 15) }
        assertTrue(fps.take(15).all { it == null })
        assertEquals(15, fps[15])
        assertEquals(15, fps.last())
        // 1.5초 멈춘 뒤 한 프레임: 앞 프레임은 모두 창 밖
        assertEquals(1, meter.add(29 * 1_000L / 15 + 1_500))
    }

    @Test
    fun `다시 붙이면 fps를 처음부터 다시 잰다`() {
        val preview = SkeletonPreview(1_000)
        preview.attach { }
        (0..30).forEach { i -> preview.offer(frame(i * 100L), Posture.STANDING, i * 100L) }
        assertEquals(10, preview.take()?.inferenceFps)

        preview.detach()
        preview.attach { }
        preview.offer(frame(10_000), Posture.STANDING, 10_000)
        assertNull(preview.take()?.inferenceFps)
    }
}
