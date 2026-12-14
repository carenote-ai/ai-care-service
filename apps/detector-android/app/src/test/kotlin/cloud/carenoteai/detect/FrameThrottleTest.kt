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
    }
}
