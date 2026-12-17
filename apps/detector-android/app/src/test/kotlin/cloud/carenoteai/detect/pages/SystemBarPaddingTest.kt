package cloud.carenoteai.detect.pages

import org.junit.Assert.assertEquals
import org.junit.Test

/** 이슈 #661 할 일 1번: 화면 루트의 패딩 = 레이아웃이 정한 패딩 + 시스템 바 인셋. 인셋이 다시 와도 쌓이지 않습니다. */
class SystemBarPaddingTest {
    @Test
    fun `레이아웃 패딩에 시스템 바 인셋을 더한다`() {
        val base = Edges(24, 24, 24, 24)
        assertEquals(Edges(24, 87, 24, 150), base + Edges(0, 63, 0, 126))
    }

    @Test
    fun `인셋이 바뀌면 처음 패딩에서 다시 더한다`() {
        val base = Edges(0, 0, 0, 0)
        val gesture = base + Edges(0, 63, 0, 63)
        val threeButton = base + Edges(0, 63, 0, 126)
        assertEquals(Edges(0, 63, 0, 63), gesture)
        assertEquals(Edges(0, 63, 0, 126), threeButton)
    }
}
