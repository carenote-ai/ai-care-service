package cloud.carenoteai.detect

import cloud.carenoteai.detect.service.RestartPolicy
import org.junit.Assert.assertEquals
import org.junit.Test

class RestartPolicyTest {
    @Test
    fun `설치 전이면 재부팅 뒤 아무것도 하지 않는다`() {
        assertEquals(RestartPolicy.Action.NONE, RestartPolicy.afterBoot(isDetectionStarted = false, canDrawOverlays = true))
        assertEquals(RestartPolicy.Action.NONE, RestartPolicy.afterBoot(isDetectionStarted = false, canDrawOverlays = false))
    }

    @Test
    fun `감지를 켰고 화면을 띄울 수 있으면 감지 화면을 띄운다`() {
        assertEquals(RestartPolicy.Action.OPEN_RUNNING_SCREEN, RestartPolicy.afterBoot(isDetectionStarted = true, canDrawOverlays = true))
    }

    @Test
    fun `화면을 띄울 수 없으면 다시 시작 알림을 띄운다`() {
        assertEquals(RestartPolicy.Action.NOTIFY_TO_RESTART, RestartPolicy.afterBoot(isDetectionStarted = true, canDrawOverlays = false))
    }
}
