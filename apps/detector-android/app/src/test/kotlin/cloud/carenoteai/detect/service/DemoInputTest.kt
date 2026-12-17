package cloud.carenoteai.detect.service

import android.graphics.Bitmap
import cloud.carenoteai.detect.judge.Posture
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 시연용 영상 입력의 시작·멈춤 조건(03 F-DET-08, 이슈 #162). 영상 읽기와 화면은 debug 빌드에 있어 여기서는 연결 규칙만 봅니다. */
class DemoInputTest {
    private var offered = 0
    private val sink: (Bitmap) -> Boolean = { offered++; true }

    @After
    fun reset() {
        DemoInput.onServiceStopped()
        DemoInput.onAllowedChanged(false)
        DemoInput.onStopRequested = null
        DemoInput.onChangedListener = null
    }

    @Test
    fun `데모 모드 허용이 꺼져 있으면 시작하지 않는다`() {
        DemoInput.frameSink = sink
        DemoInput.onAllowedChanged(false)
        assertFalse(DemoInput.start())
        assertFalse(DemoInput.isActive)
    }

    @Test
    fun `감지 서비스의 입력구가 없으면 시작하지 않는다`() {
        DemoInput.onAllowedChanged(true)
        assertFalse(DemoInput.start())
        assertFalse(DemoInput.isActive)
    }

    @Test
    fun `허용되고 입력구가 있으면 시작하고, 허용이 꺼지면 바로 멈춰 영상 쪽에 알린다`() {
        DemoInput.frameSink = sink
        DemoInput.onAllowedChanged(true)
        var stopRequests = 0
        DemoInput.onStopRequested = { stopRequests++ }
        assertTrue(DemoInput.start())
        assertTrue(DemoInput.isActive)

        // 같은 값을 다시 받아도(설정 버전이 같은 받기) 데모는 이어집니다.
        DemoInput.onAllowedChanged(true)
        assertTrue(DemoInput.isActive)
        assertEquals(0, stopRequests)

        DemoInput.onAllowedChanged(false)
        assertFalse(DemoInput.isActive)
        assertEquals(1, stopRequests)
        // 이미 멈췄으면 다시 알리지 않습니다.
        DemoInput.stop()
        assertEquals(1, stopRequests)
    }

    @Test
    fun `감지 서비스가 멈추면 데모도 멈추고 입력구를 뗀다`() {
        DemoInput.frameSink = sink
        DemoInput.onAllowedChanged(true)
        assertTrue(DemoInput.start())
        DemoInput.onServiceStopped()
        assertFalse(DemoInput.isActive)
        assertNull(DemoInput.frameSink)
    }

    @Test
    fun `데모 중일 때만 판정 상태를 남기고, 시작할 때 지난 값을 지운다`() {
        DemoInput.frameSink = sink
        DemoInput.onAllowedChanged(true)
        DemoInput.onJudged(Posture.LYING)
        DemoInput.onFall(70.0)
        assertNull(DemoInput.lastPosture)
        assertNull(DemoInput.lastFallScore)

        assertTrue(DemoInput.start())
        var changes = 0
        DemoInput.onChangedListener = { changes++ }
        DemoInput.onJudged(Posture.LYING)
        DemoInput.onJudged(Posture.LYING)
        DemoInput.onFall(72.5)
        assertEquals(Posture.LYING, DemoInput.lastPosture)
        assertEquals(72.5, DemoInput.lastFallScore!!, 0.0)
        // 자세가 그대로면 다시 알리지 않습니다.
        assertEquals(2, changes)

        DemoInput.stop()
        assertTrue(DemoInput.start())
        assertNull(DemoInput.lastPosture)
        assertNull(DemoInput.lastFallScore)
    }
}
