package cloud.carenoteai.detect.pages

/** 처음 열 때(`DT-010`) 받아야 하는 권한. 화면은 빠진 것만 요청합니다. */
enum class RequiredPermission {
    CAMERA,
    NOTIFICATION,

    /** 절전 모드 제외(배터리 최적화 무시) */
    BATTERY_OPTIMIZATION,

    /** 다른 앱 위에 표시. 재부팅 뒤 감지 화면을 사람 손 없이 띄우는 데 씁니다([cloud.carenoteai.detect.service.RestartPolicy]). */
    OVERLAY,
}

object PermissionChecklist {
    fun missing(granted: Map<RequiredPermission, Boolean>): List<RequiredPermission> =
        RequiredPermission.entries.filter { granted[it] != true }
}
