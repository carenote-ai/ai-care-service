package cloud.carenoteai.detect

import cloud.carenoteai.detect.pose.FrameThrottle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class FrameThrottleTest {
    @Test
    fun `fps 간격보다 이른 프레임은 버린다`() {
        val throttle = FrameThrottle(10) // 100ms 간격
        assertTrue(throttle.shouldProcess(1_000))
        assertFalse(throttle.shouldProcess(1_050))
        assertFalse(throttle.shouldProcess(1_099))
        assertTrue(throttle.shouldProcess(1_100))
    }

    @Test
    fun `30fps 카메라 1초에서 설정 fps만큼 넘긴다`() {
        val throttle = FrameThrottle(15)
        val accepted = (0 until 30).count { throttle.shouldProcess(it * 1000L / 30) }
        assertEquals(15, accepted)
    }

    @Test
    fun `fps가 0 이하이면 만들 수 없다`() {
        assertThrows(IllegalArgumentException::class.java) { FrameThrottle(0) }
        assertThrows(IllegalArgumentException::class.java) { FrameThrottle(15).setFps(0) }
    }

    @Test
    fun `발열 단계로 fps를 바꾸면 카메라를 다시 열지 않고 다음 프레임부터 그 간격을 쓴다 (#118)`() {
        val throttle = FrameThrottle(15)
        val before = (0 until 30).count { throttle.shouldProcess(it * 1000L / 30) }
        throttle.setFps(5)
        val after = (30 until 60).count { throttle.shouldProcess(it * 1000L / 30) }
        assertEquals(15, before)
        assertEquals(5, after)
    }
}
