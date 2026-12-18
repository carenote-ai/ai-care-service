package cloud.carenoteai.detect.pages

import cloud.carenoteai.detect.R
import org.junit.Assert.assertEquals
import org.junit.Test

/** 이슈 #958 할 일 7번: `DT-040`은 받은 설정의 대상자가 운영 중이 아니면 상태 자리에 "운영 준비 중"을 보인다. */
class RunningStatusTextTest {
    @Test
    fun `대상자가 준비 중이면 운영 준비 중 문구를 보인다`() {
        assertEquals(R.string.dt040_preparing, RunningStatusText.idle(hasConfig = true, isRecipientActive = false))
    }

    @Test
    fun `운영 중이 되거나 상태를 아직 모르면 돌봄 진행 중으로 돌아간다`() {
        assertEquals(R.string.dt040_running, RunningStatusText.idle(hasConfig = true, isRecipientActive = true))
        assertEquals(R.string.dt040_running, RunningStatusText.idle(hasConfig = true, isRecipientActive = null))
    }

    @Test
    fun `설정을 한 번도 받지 못했으면 대상자 상태와 상관없이 연결 오류다`() {
        assertEquals(R.string.error_config_unavailable, RunningStatusText.idle(hasConfig = false, isRecipientActive = false))
    }
}
