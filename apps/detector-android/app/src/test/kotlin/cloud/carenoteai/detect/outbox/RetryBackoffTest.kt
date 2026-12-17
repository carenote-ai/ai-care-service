package cloud.carenoteai.detect.outbox

import org.junit.Assert.assertEquals
import org.junit.Test

class RetryBackoffTest {
    @Test
    fun `실패할 때마다 1초에서 두 배로 늘리고 60초에서 멈춘다`() {
        val delays = (1..9).map { RetryBackoff.delayMs(it) }
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 32_000L, 60_000L, 60_000L, 60_000L), delays)
        assertEquals(60_000L, RetryBackoff.delayMs(1_000))
    }
}
