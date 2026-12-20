package cloud.carenoteai.detect.heartbeat

import cloud.carenoteai.detect.config.DeviceConfig
import cloud.carenoteai.detect.config.contractResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 이슈 #118 완료 조건 3번: 온도를 높게 흉내 내면 추론 fps가 10, 5로 내려가고, 내려가면 되돌린다(02 F-DEV-04, G-16). */
class ThermalThrottleTest {
    /** 시험용 서버 응답의 값(15, [10, 5], 45℃). config/detection.yaml과 같은 값입니다. */
    private val device = DeviceConfig.fromDetection(contractResponse().getJSONObject("data").getJSONObject("detection"))
    private val hot = device.highTempC + 1.0
    private val cool = device.highTempC - 1.0

    private fun throttle() = ThermalThrottle(device.inferenceFps, device.thermalFpsSteps, device.highTempC)

    @Test
    fun `온도가 기준 이상이면 15에서 10, 5로 한 단계씩 내려가고 마지막 단계에서 멈춘다`() {
        val throttle = throttle()
        assertEquals(15, throttle.fps)
        assertEquals(10, throttle.evaluate(hot))
        assertEquals(5, throttle.evaluate(hot))
        assertEquals(5, throttle.evaluate(hot))
    }

    @Test
    fun `기준 온도와 같으면 높은 것으로 본다(서버 HIGH_TEMPERATURE와 같음)`() {
        assertEquals(10, throttle().evaluate(device.highTempC.toDouble()))
    }

    @Test
    fun `온도가 내려가면 5에서 10, 15로 한 단계씩 되돌린다`() {
        val throttle = throttle()
        throttle.evaluate(hot)
        throttle.evaluate(hot)
        assertEquals(10, throttle.evaluate(cool))
        assertEquals(15, throttle.evaluate(cool))
        assertEquals(15, throttle.evaluate(cool))
    }

    @Test
    fun `마지막 단계(5)까지 내려갔을 때만 느려짐으로 본다 - 영상 송출을 멈추는 기준 (03 F-DET-07, #1017)`() {
        val throttle = throttle()
        assertFalse(throttle.isAtLowestStep)
        throttle.evaluate(hot)
        assertFalse(throttle.isAtLowestStep)
        throttle.evaluate(hot)
        assertTrue(throttle.isAtLowestStep)
        // 송출을 멈춰도 추론은 마지막 단계 fps로 계속 돕니다(낙상 감지는 그대로).
        assertEquals(5, throttle.fps)
        throttle.evaluate(cool)
        assertFalse(throttle.isAtLowestStep)
    }

    @Test
    fun `온도를 읽지 못하면 단계를 그대로 둔다`() {
        val throttle = throttle()
        throttle.evaluate(hot)
        assertEquals(10, throttle.evaluate(null))
    }

    @Test
    fun `새 설정의 단계 수가 줄면 마지막 단계로 맞추고, 단계 값이 기준 fps보다 크면 기준 fps를 쓴다`() {
        val throttle = throttle()
        throttle.evaluate(hot)
        throttle.evaluate(hot)
        throttle.update(baseFps = 12, steps = listOf(8), highTempC = device.highTempC)
        assertEquals(1, throttle.level)
        assertEquals(8, throttle.fps)
        throttle.update(baseFps = 6, steps = listOf(8), highTempC = device.highTempC)
        assertEquals(6, throttle.fps)
    }
}
