package cloud.carenoteai.detect

import cloud.carenoteai.detect.pages.FillCenterMapper
import org.junit.Assert.assertEquals
import org.junit.Test

class FillCenterMapperTest {
    private val delta = 0.001f

    @Test
    fun `비율이 같으면 그대로 늘린다`() {
        val mapper = FillCenterMapper(imageWidth = 480, imageHeight = 640, viewWidth = 960, viewHeight = 1280)
        assertEquals(480f, mapper.x(0.5f), delta)
        assertEquals(1280f, mapper.y(1f), delta)
    }

    @Test
    fun `화면이 더 넓으면 위아래를 잘라 가운데 맞춘다`() {
        // 영상 480x640을 화면 960x960에 꽉 채우면 배율 2, 세로 1280 중 960만 보임 → 위로 160 옮김
        val mapper = FillCenterMapper(imageWidth = 480, imageHeight = 640, viewWidth = 960, viewHeight = 960)
        assertEquals(0f, mapper.x(0f), delta)
        assertEquals(-160f, mapper.y(0f), delta)
        assertEquals(480f, mapper.y(0.5f), delta)
    }

    @Test
    fun `전면 카메라는 좌우만 뒤집는다`() {
        val mapper = FillCenterMapper(imageWidth = 480, imageHeight = 640, viewWidth = 960, viewHeight = 1280, isMirrored = true)
        assertEquals(720f, mapper.x(0.25f), delta)
        assertEquals(320f, mapper.y(0.25f), delta)
    }
}
