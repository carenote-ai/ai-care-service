package cloud.carenoteai.detect

import cloud.carenoteai.detect.pages.InstallCheckState
import cloud.carenoteai.detect.pages.NextAfterPermissions
import cloud.carenoteai.detect.pages.RecognitionState
import cloud.carenoteai.detect.pose.Landmark
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class InstallCheckStateTest {
    @Test
    fun `대상자 정보가 없으면 확인도 설치 완료도 못 하고 다시 등록해야 한다`() {
        // 등록 뒤 설치 완료 전에 앱이 다시 열린 경우(이름·주소는 저장하지 않음). 다른 집에 설치되는 것을 막습니다(회의1202 43번).
        val state = InstallCheckState(hasTarget = false, isConfigOk = true, isHomeConfirmed = false)
        assertTrue(state.needsReRegister)
        assertFalse(state.canConfirmHome)
        assertFalse(state.canComplete)
        // 어떻게든 확인 상태가 되어도 설치 완료는 켜지지 않습니다.
        assertFalse(state.copy(isHomeConfirmed = true).canComplete)
    }

    @Test
    fun `설정을 읽지 못하면 이 댁 확인을 눌러도 설치 완료가 켜지지 않는다`() {
        val state = InstallCheckState(hasTarget = true, isConfigOk = false, isHomeConfirmed = false)
        assertTrue(state.canConfirmHome)
        assertFalse(state.copy(isHomeConfirmed = true).canComplete)
    }

    @Test
    fun `대상자 정보와 설정이 있고 이 댁을 확인해야 설치 완료가 켜진다`() {
        val state = InstallCheckState(hasTarget = true, isConfigOk = true, isHomeConfirmed = false)
        assertFalse(state.needsReRegister)
        assertFalse(state.canComplete)
        val confirmed = state.copy(isHomeConfirmed = true)
        assertTrue(confirmed.canComplete)
        assertFalse(confirmed.canConfirmHome)
    }

    @Test
    fun `권한 화면의 다음 - 등록 전은 QR, 방금 등록은 설치 확인, 정보 없이 토큰만 있으면 다시 등록`() {
        assertEquals(NextAfterPermissions.REGISTER, NextAfterPermissions.of(hasCredentials = false, hasTarget = false))
        assertEquals(NextAfterPermissions.INSTALL_CHECK, NextAfterPermissions.of(hasCredentials = true, hasTarget = true))
        assertEquals(NextAfterPermissions.REGISTER_AGAIN, NextAfterPermissions.of(hasCredentials = true, hasTarget = false))
    }

    @Test
    fun `인식 상태 - 사람 없음, 일부 가림, 잘 보임`() {
        assertEquals(RecognitionState.NO_PERSON, RecognitionState.of(emptyList()))
        assertEquals(RecognitionState.VISIBLE, RecognitionState.of(listOf(Landmark(0.2f, 0.1f, 0f, 1f), Landmark(0.5f, 0.9f, 0f, 1f))))
        assertEquals(RecognitionState.PARTLY_HIDDEN, RecognitionState.of(listOf(Landmark(0.2f, 0.1f, 0f, 1f), Landmark(0.5f, 1.2f, 0f, 1f))))
        assertEquals(RecognitionState.PARTLY_HIDDEN, RecognitionState.of(listOf(Landmark(-0.1f, 0.5f, 0f, 1f))))
    }
}
