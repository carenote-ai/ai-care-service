package cloud.carenoteai.detect.shadow

import cloud.carenoteai.detect.config.ShadowRecordRules
import java.time.ZonedDateTime
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 기록 전용 메시지를 보낼지(명세 03 F-DET-02 "보내는 조건"·"보내는 간격 제한", 이슈 #596 할 일 7번) */
class ShadowRecordGateTest {
    private var rules: ShadowRecordRules? = ShadowRecordRules(recordThreshold = 0.58, recordMinIntervalSec = 300, recordMaxPerDay = 20)
    private val gate = ShadowRecordGate(rules = { rules }, lookbackMs = { 10_000L })

    /** 한국 시간 2026-12-14 03:00을 프레임 시계 0으로 둡니다. */
    private val offset = ZonedDateTime.of(2026, 12, 14, 3, 0, 0, 0, ZoneId.of("Asia/Seoul")).toInstant().toEpochMilli()

    private fun window(endMs: Long, score: Double = 0.7) = ScoredWindow(endMs - 3_000, endMs, "3f9c0a1b7d2e", score)

    @Test
    fun `규칙 후보가 없고 점수가 기준 이상이면 보낸다`() {
        assertTrue(gate.decide(window(60_000, score = 0.58), offset))
    }

    @Test
    fun `점수가 기준보다 낮으면 보내지 않는다`() {
        assertFalse(gate.decide(window(60_000, score = 0.5799), offset))
    }

    @Test
    fun `창이 끝난 때부터 거슬러 10초 안에 규칙 후보가 있었으면 보내지 않는다`() {
        gate.onRuleCandidate(50_500)
        assertFalse(gate.decide(window(60_000), offset))
        // 10초보다 앞이면 보냄
        assertTrue(gate.decide(window(61_000), offset))
    }

    @Test
    fun `창이 끝난 뒤에 나온 후보는 보지 않는다`() {
        gate.onRuleCandidate(62_000)
        assertTrue(gate.decide(window(60_000), offset))
    }

    @Test
    fun `마지막으로 보낸 뒤 300초 안에는 다시 보내지 않는다`() {
        assertTrue(gate.decide(window(60_000), offset))
        assertFalse(gate.decide(window(60_000 + 299_999), offset))
        assertTrue(gate.decide(window(60_000 + 300_000), offset))
    }

    @Test
    fun `하루 상한을 넘기지 않고 한국 시간 0시에 새로 센다`() {
        rules = ShadowRecordRules(recordThreshold = 0.58, recordMinIntervalSec = 0, recordMaxPerDay = 2)
        assertTrue(gate.decide(window(1_000), offset))
        assertTrue(gate.decide(window(2_000), offset))
        assertFalse(gate.decide(window(3_000), offset))
        // 03:00부터 21시간 뒤는 다음 날 00:00(한국 시간)
        val nextDay = 21L * 3_600_000
        assertTrue(gate.decide(window(nextDay), offset))
    }

    @Test
    fun `기준값을 모르면 보내지 않는다`() {
        rules = null
        assertFalse(gate.decide(window(60_000, score = 0.99), offset))
    }

    @Test
    fun `보내지 않기로 한 창은 간격과 상한에 세지 않는다`() {
        rules = ShadowRecordRules(recordThreshold = 0.58, recordMinIntervalSec = 300, recordMaxPerDay = 1)
        assertFalse(gate.decide(window(60_000, score = 0.1), offset))
        assertTrue(gate.decide(window(61_000), offset))
        assertEquals(false, gate.decide(window(10_000_000), offset))
    }
}
