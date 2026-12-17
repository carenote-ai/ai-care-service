package cloud.carenoteai.detect.realtime

import cloud.carenoteai.detect.outbox.OutboxPolicy
import cloud.carenoteai.detect.outbox.RetryBackoff

/**
 * WebSocket 재연결 간격(이슈 #122 할 일 4번, 03 F-DET-07, 개발 작업 가이드 4 "푸시·연결").
 * 1초 → 2초 → 4초 … 최대 60초에 ±30% 지터를 더합니다. 서버가 다시 켜질 때 모든 기기가 같은 순간에 붙지 않게 하려는 것입니다.
 * 간격의 뼈대는 재전송([RetryBackoff], 같은 명세 값)과 같고, 지터를 더한 뒤에도 60초를 넘지 않게 자릅니다(완료 조건 3번).
 * config/detection.yaml에 재연결 간격·지터 키가 없어 명세 값을 둡니다(PR 본문).
 */
object ReconnectBackoff {
    /** 지터 비율. 간격의 ±30% 안에서 고릅니다. */
    const val JITTER_RATIO = 0.3 // 숫자 허용: 이슈 #122 할 일 4번 값(설정 키 없음)

    /**
     * [failures]번째 연속 실패 뒤 기다릴 시간. [failures]는 1부터 셉니다.
     * [random]은 0 이상 1 미만의 수를 돌려줍니다(시험에서 고정).
     */
    fun delayMs(failures: Int, random: () -> Double): Long {
        val base = RetryBackoff.delayMs(failures)
        val factor = 1.0 + JITTER_RATIO * (random() * 2.0 - 1.0) // 숫자 허용: 0~1을 -1~1로 바꾸는 계산
        val jittered = Math.round(base * factor)
        return jittered.coerceIn(1L, OutboxPolicy.RETRY_MAX_DELAY_MS)
    }
}
