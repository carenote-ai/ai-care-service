package cloud.carenoteai.detect.pages

/**
 * 설치 확인(`DT-030`)에서 버튼을 켤지 정합니다(명세 F-DEV-02 5번, 05장 `DT-030` [확정], 회의1202 43번).
 * - 대상자 이름·주소가 메모리에 없으면(등록 뒤 앱이 다시 열림 등) "이 댁이 맞습니까"를 확인할 수 없으므로 다시 등록해야 합니다.
 * - "설치 완료"는 대상자 정보가 있고, 감지 설정을 읽었고, "네, 맞습니다"를 누른 뒤에만 켜집니다.
 */
data class InstallCheckState(val hasTarget: Boolean, val isConfigOk: Boolean, val isHomeConfirmed: Boolean) {
    val needsReRegister: Boolean get() = !hasTarget
    val canConfirmHome: Boolean get() = hasTarget && !isHomeConfirmed
    val canComplete: Boolean get() = hasTarget && isConfigOk && isHomeConfirmed
}

/** 권한 화면(`DT-010`)의 "다음"이 갈 곳 */
enum class NextAfterPermissions {
    /** 등록 전: QR 등록 */
    REGISTER,

    /** 방금 등록해 대상자 정보가 메모리에 있음: 설치 확인 */
    INSTALL_CHECK,

    /** 등록은 했지만 대상자 정보가 없음(설치 완료 전에 앱이 다시 열림): 저장한 토큰을 지우고 다시 등록 */
    REGISTER_AGAIN,
    ;

    companion object {
        fun of(hasCredentials: Boolean, hasTarget: Boolean): NextAfterPermissions = when {
            !hasCredentials -> REGISTER
            hasTarget -> INSTALL_CHECK
            else -> REGISTER_AGAIN
        }
    }
}

/** 설치 확인 화면의 인식 상태(05장 `DT-030`). 숫자 기준 없이 "관절이 모두 화면 안에 있는가"로만 가립니다. */
enum class RecognitionState {
    /** 사람이 보이고 관절이 모두 화면 안 */
    VISIBLE,

    /** 사람은 보이지만 일부 관절이 화면 밖(머리나 발이 잘림) */
    PARTLY_HIDDEN,

    /** 사람을 찾지 못함 */
    NO_PERSON,
    ;

    companion object {
        fun of(landmarks: List<cloud.carenoteai.detect.pose.Landmark>): RecognitionState = when {
            landmarks.isEmpty() -> NO_PERSON
            landmarks.all { it.x in 0f..1f && it.y in 0f..1f } -> VISIBLE
            else -> PARTLY_HIDDEN
        }
    }
}
