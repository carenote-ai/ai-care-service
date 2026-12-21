package cloud.carenoteai.detect.pages

import androidx.annotation.StringRes
import cloud.carenoteai.detect.R

/**
 * `DT-040` 1번 상태 자리의 문구(사건 모드가 아닐 때, 05장 `DT-040`).
 * - 설정을 한 번도 받지 못했으면 연결 오류(02 F-DEV-06 3번)
 * - 받은 설정의 대상자가 운영 중(`ACTIVE`)이 아니면 "운영 준비 중"과 "낙상 알림이 아직 가지 않습니다"(F-DEV-06 2번, 부록 B 356번, #958)
 * - 그 밖에는 "돌봄 진행 중". 대상자 상태를 아직 모르면(`null`) 이전처럼 "돌봄 진행 중"입니다.
 */
object RunningStatusText {
    @StringRes
    fun idle(hasConfig: Boolean, isRecipientActive: Boolean?): Int = when {
        !hasConfig -> R.string.error_config_unavailable
        isRecipientActive == false -> R.string.dt040_preparing
        else -> R.string.dt040_running
    }
}
