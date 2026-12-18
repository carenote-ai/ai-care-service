package cloud.carenoteai.detect.shadow

import cloud.carenoteai.detect.config.ShadowRecordRules
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/**
 * 규칙이 놓친 낙상의 기록 전용 메시지(`SHADOW_FALL_RECORD`)를 보낼지 정합니다(명세 03 F-DET-02, 부록 B 320번, `[제안]`·보안 확인 전, 이슈 #596 할 일 7번).
 * 사건·경보·체인·119·서버 재계산과 상관이 없고, 판정 결과를 바꾸지 않습니다.
 *
 * 보내는 조건(모두 만족):
 * 1. 창 점수가 `shadow.record_threshold` 이상
 * 2. 그 창이 끝난 시각부터 거슬러 [lookbackMs](`fall.clip_before_sec` + `fall.clip_after_sec`, 부록 B 344번) 안에 규칙 낙상 후보가 없음.
 *    후보가 있던 프레임은 [onRuleCandidate]로 받습니다. 무동작 확인에서 취소한 후보도 후보입니다.
 * 3. 마지막으로 보낸 뒤 `shadow.record_min_interval_sec`이 지남
 * 4. 그날(한국 시간 0시 기준) 보낸 수가 `shadow.record_max_per_day` 미만
 *
 * 보낸 수와 마지막 시각은 메모리에만 둡니다. 감지 서비스를 다시 켜면 처음부터 셉니다(PR 본문 "확인이 필요한 점").
 * 전송 실패는 다시 보내지 않으므로(명세) 보내기로 정한 때 센 값을 그대로 둡니다.
 * 판정 스레드([onRuleCandidate])와 섀도 스레드([decide])가 같이 부르므로 메서드마다 잠급니다.
 */
class ShadowRecordGate(
    private val rules: () -> ShadowRecordRules?,
    private val lookbackMs: () -> Long,
) {
    /** 후보가 있던 프레임 시각(프레임 시계). 오래된 것은 버립니다. */
    private val candidateFrames = ArrayDeque<Long>()
    private var lastSentEpochMs: Long? = null
    private var day: LocalDate? = null
    private var sentToday = 0

    @Synchronized
    fun onRuleCandidate(atMs: Long) {
        candidateFrames.addLast(atMs)
        val keepFrom = atMs - lookbackMs() * KEEP_LOOKBACKS
        while (candidateFrames.isNotEmpty() && candidateFrames.first() < keepFrom) candidateFrames.removeFirst()
    }

    /**
     * [window]로 기록 전용 메시지를 보낼지 정합니다. 보낼 거면 참이고, 보낸 것으로 셉니다.
     * [epochOffsetMs]는 기기 시각(1970년부터의 밀리초)에서 프레임 시계를 뺀 값입니다(낙상 이벤트와 같은 변환).
     */
    @Synchronized
    fun decide(window: ScoredWindow, epochOffsetMs: Long): Boolean {
        val current = rules() ?: return false
        if (window.score < current.recordThreshold) return false
        val from = window.endMs - lookbackMs()
        if (candidateFrames.any { it in from..window.endMs }) return false

        val exceededEpochMs = window.endMs + epochOffsetMs
        val last = lastSentEpochMs
        if (last != null && exceededEpochMs - last < current.recordMinIntervalSec * MS_PER_SEC) return false
        val today = Instant.ofEpochMilli(exceededEpochMs).atZone(KST).toLocalDate()
        if (today != day) {
            day = today
            sentToday = 0
        }
        if (sentToday >= current.recordMaxPerDay) return false

        lastSentEpochMs = exceededEpochMs
        sentToday += 1
        return true
    }

    private companion object {
        /** 명세 "하루(한국 시간 0시 기준)" */
        val KST: ZoneId = ZoneId.of("Asia/Seoul")
        const val MS_PER_SEC = 1_000L // 숫자 허용: 단위 변환
        /** 섀도 스레드가 늦게 볼 수 있어, 거슬러 보는 시간의 두 배까지 후보 시각을 남깁니다. */
        const val KEEP_LOOKBACKS = 2 // 숫자 허용: 메모리 정리 여유(판정과 무관)
    }
}
