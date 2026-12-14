package cloud.carenoteai.detect.pages

/**
 * 설치 확인 화면(`DT-030`)에 보여 줄 대상자 이름과 동까지의 주소.
 * 등록 응답(`POST /devices`, 계약 PR 뒤)으로 한 번만 받아 메모리에만 두고, 설치 완료를 누르면 지웁니다. 폰에 저장하지 않습니다
 * (이슈 #96 하지 말 것, 부록 B 79번. 이 방식은 보안 확인 전 — PR 본문).
 */
data class InstallTarget(val recipientName: String, val addressRegion: String)

object InstallTargetHolder {
    @Volatile
    var current: InstallTarget? = null
}
