package cloud.carenoteai.detect.service

/**
 * 재부팅·앱 업데이트 뒤 감지를 어떻게 다시 켤지 정합니다.
 *
 * Android 15부터 `BOOT_COMPLETED` 수신기는 카메라 포그라운드 서비스를 바로 시작할 수 없습니다. 그래서 감지 화면(`DT-040`)을
 * 띄우고, 화면이 보이는 동안 서비스를 시작합니다. 백그라운드에서 화면을 띄우려면 "다른 앱 위에 표시" 권한이 있어야 합니다.
 * 권한이 없으면 눌러서 다시 시작하는 알림을 띄웁니다(사람 손이 필요함 — PR 본문).
 */
object RestartPolicy {
    enum class Action {
        /** 감지를 켠 적이 없음(설치 전). 아무것도 하지 않음 */
        NONE,

        /** 감지 화면을 띄우고 그 화면이 서비스를 시작함 */
        OPEN_RUNNING_SCREEN,

        /** 화면을 띄울 수 없음. 눌러서 다시 시작하는 알림 */
        NOTIFY_TO_RESTART,
    }

    fun afterBoot(isDetectionStarted: Boolean, canDrawOverlays: Boolean): Action = when {
        !isDetectionStarted -> Action.NONE
        canDrawOverlays -> Action.OPEN_RUNNING_SCREEN
        else -> Action.NOTIFY_TO_RESTART
    }
}
