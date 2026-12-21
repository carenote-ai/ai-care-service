package cloud.carenoteai.detect.config

/**
 * 영상 송출 화질(서버 응답 `detection.live`, 03 F-LIVE-03 7번, 06장 3-9, 부록 B 365번, 이슈 #1019).
 * 값은 `config/detection.yaml`의 `live.video_width`·`live.video_height`·`live.video_fps`이고, 앱을 다시 빌드하지 않고 서버 설정으로 바꿉니다.
 */
data class LiveVideoQuality(
    /** 가로(픽셀) */
    val width: Int,
    /** 세로(픽셀) */
    val height: Int,
    /** 초당 프레임 수 */
    val fps: Int,
) {
    companion object {
        /**
         * 칸이 없는 응답(이 칸을 주기 전의 서버)이거나 아직 설정을 받지 못했을 때 보내는 화질입니다(06장 3-9).
         * 명세 F-LIVE-03 7번의 권장 화질 480p·15fps이고 `config/detection.yaml`의 값과 같습니다. 송출을 막지 않으려고 둔 기본값입니다.
         */
        val DEFAULT = LiveVideoQuality(width = 640, height = 480, fps = 15) // 숫자 허용: 칸이 없는 응답의 기본값(명세 F-LIVE-03 7번 480p·15fps, 06장 3-9)

        /** 지금 받은 기기 설정의 화질. 설정을 아직 받지 못했으면 [DEFAULT]입니다. */
        fun of(config: DeviceConfig?): LiveVideoQuality = config?.liveVideo ?: DEFAULT
    }
}
