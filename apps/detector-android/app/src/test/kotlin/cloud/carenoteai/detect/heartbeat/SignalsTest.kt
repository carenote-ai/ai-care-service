package cloud.carenoteai.detect.heartbeat

import cloud.carenoteai.detect.judge.BodyPosition
import cloud.carenoteai.detect.judge.Point
import cloud.carenoteai.detect.judge.SidePair
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** heartbeat에 싣는 신호: `isTooDark`, `lastMotionAt`, `actualFps`(02 F-DEV-04, 부록 B 182번, 이슈 #118 할 일 1번). */
class SignalsTest {
    @Test
    fun `밝기가 기준 미만으로 10초 이어져야 너무 어둡다`() {
        val meter = DarknessMeter()
        meter.onLuma(39.0, 0, 40)
        meter.onLuma(10.0, 9_000, 40)
        assertFalse(meter.isTooDark(9_999, 10))
        assertTrue(meter.isTooDark(10_000, 10))
    }

    @Test
    fun `기준 이상인 프레임이 하나라도 오면 다시 센다`() {
        val meter = DarknessMeter()
        meter.onLuma(0.0, 0, 40)
        meter.onLuma(40.0, 5_000, 40)
        meter.onLuma(0.0, 6_000, 40)
        assertFalse(meter.isTooDark(15_000, 10))
        assertTrue(meter.isTooDark(16_000, 10))
    }

    private fun at(x: Double, y: Double) = BodyPosition(SidePair(Point(x, y), Point(x + 0.1, y)), SidePair(Point(x, y + 0.3), Point(x + 0.1, y + 0.3)))

    @Test
    fun `어깨·엉덩이가 신체 길이의 기준 비율 이상 움직여야 마지막 움직임 시각이 바뀐다`() {
        val marker = MotionMarker()
        marker.onBody(at(0.0, 0.0), 1.0, 1_000, 0.05)
        assertNull(marker.lastMotionEpochMs)
        marker.onBody(at(0.04, 0.0), 1.0, 2_000, 0.05)
        assertNull(marker.lastMotionEpochMs)
        marker.onBody(at(0.06, 0.0), 1.0, 3_000, 0.05)
        assertEquals(3_000L, marker.lastMotionEpochMs)
    }

    @Test
    fun `작은 흔들림이 쌓여도 기준 자리에서 멀어지지 않으면 움직임이 아니다`() {
        val marker = MotionMarker()
        marker.onBody(at(0.0, 0.0), 1.0, 0, 0.05)
        repeat(20) { i -> marker.onBody(at(if (i % 2 == 0) 0.03 else 0.0, 0.0), 1.0, 100L * (i + 1), 0.05) }
        assertNull(marker.lastMotionEpochMs)
    }

    @Test
    fun `실제 추론 fps는 지난번부터 결과가 나온 프레임 수를 지난 시간으로 나눈다`() {
        val meter = FpsMeter(0)
        repeat(600) { meter.onFrame() }
        assertEquals(10.0, meter.take(60_000), 1e-9)
        assertEquals(0.0, meter.take(120_000), 1e-9)
    }
}
