package cloud.carenoteai.detect.heartbeat

import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 이슈 #118 할 일 3번: 카메라를 열지 못하면 간격을 늘려 다시 시도하고, `camera_fail_min`분 넘게 실패하면 heartbeat에 카메라 실패를 싣는다. */
class CameraHealthTest {
    private val failMin = 5
    private val start = 1_000L
    private fun min(value: Long) = TimeUnit.MINUTES.toMillis(value)

    @Test
    fun `열기를 시도하기 전과 열린 뒤는 정상이다`() {
        val health = CameraHealth()
        assertTrue(health.isCameraOk(start, failMin))
        health.onAttempt(start)
        health.onOpened()
        assertTrue(health.isCameraOk(start + min(60), failMin))
    }

    @Test
    fun `5분까지는 정상으로 보고 5분을 넘게 열지 못하면 실패다`() {
        val health = CameraHealth()
        health.onAttempt(start)
        health.onFailed(start + 10)
        assertTrue(health.isCameraOk(start + min(5), failMin))
        assertFalse(health.isCameraOk(start + min(5) + 1, failMin))
    }

    @Test
    fun `실패가 이어지면 다시 여는 간격이 늘고 60초에서 멈춘다`() {
        val health = CameraHealth()
        val delays = (1..9).map { health.onFailed(start + it) }
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 32_000L, 60_000L, 60_000L, 60_000L), delays)
    }

    @Test
    fun `다시 시도해도 실패 시작 시각은 처음 실패 때로 남고, 열리면 지운다`() {
        val health = CameraHealth()
        health.onFailed(start)
        health.onAttempt(start + min(3))
        health.onFailed(start + min(4))
        assertFalse(health.isCameraOk(start + min(6), failMin))
        health.onOpened()
        assertTrue(health.isCameraOk(start + min(6), failMin))
        assertEquals(1_000L, health.onFailed(start + min(7)))
    }
}
