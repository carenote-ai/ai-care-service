package cloud.carenoteai.detect.pages

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RequestGenerationTest {
    @Test
    fun `가려진 뒤 도착한 결과와 다시 보인 뒤의 지난 결과는 버린다`() {
        val generation = RequestGeneration()
        val first = generation.next()
        assertTrue(generation.isCurrent(first))

        // onStop: 나간 요청의 결과를 버림
        generation.invalidate()
        assertFalse(generation.isCurrent(first))

        // onStart로 다시 보임: 새 요청만 받음. 지난 요청의 결과는 여전히 버림(받기 줄이 둘로 늘지 않음)
        val second = generation.next()
        assertTrue(generation.isCurrent(second))
        assertFalse(generation.isCurrent(first))
    }
}
