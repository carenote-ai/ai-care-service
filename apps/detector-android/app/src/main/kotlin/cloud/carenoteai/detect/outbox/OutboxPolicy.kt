package cloud.carenoteai.detect.outbox

/**
 * 재전송 간격과 보관함 상한(03 F-DET-03 6번, 01 6 "감지 앱", 이슈 #112 할 일 2·3번). `[팀장 결정 12/1·12/3]`, 회의1202 27번, 보안 확인 전.
 * config/detection.yaml에 이 값의 키가 없어 명세 값을 여기에 둡니다. 키를 더하는 일은 설정 변경이라 이 PR 밖입니다(PR 본문).
 */
object OutboxPolicy {
    /** 첫 재전송 간격. 1초 → 2초 → 4초 … */
    const val RETRY_FIRST_DELAY_MS = 1_000L // 숫자 허용: 명세 F-DET-03 6번 값(설정 키 없음)

    /** 재전송 간격 상한 */
    const val RETRY_MAX_DELAY_MS = 60_000L // 숫자 허용: 명세 F-DET-03 6번 값(설정 키 없음)

    /** 보관함에 두는 최대 건수. 넘으면 오래된 것부터 지웁니다. */
    const val MAX_EVENTS = 20 // 숫자 허용: 명세 F-DET-03 6번 값(설정 키 없음)

    /** 보관함에 두는 최대 시간. 지나면 지웁니다(서버도 24시간이 넘으면 409 `EVENT_TOO_OLD`). */
    const val MAX_AGE_MS = 24L * 60 * 60 * 1_000 // 숫자 허용: 명세 F-DET-03 6번 값 24시간(설정 키 없음)
}

/** 실패가 이어진 횟수로 다음 재전송까지 기다릴 시간을 정합니다. [failures]는 1부터 셉니다. */
object RetryBackoff {
    fun delayMs(failures: Int): Long {
        var delay = OutboxPolicy.RETRY_FIRST_DELAY_MS
        repeat((failures - 1).coerceAtLeast(0)) {
            if (delay >= OutboxPolicy.RETRY_MAX_DELAY_MS) return OutboxPolicy.RETRY_MAX_DELAY_MS
            delay *= 2 // 숫자 허용: 간격을 두 배로 늘림(명세 1초 → 2초 → 4초)
        }
        return delay.coerceAtMost(OutboxPolicy.RETRY_MAX_DELAY_MS)
    }
}
