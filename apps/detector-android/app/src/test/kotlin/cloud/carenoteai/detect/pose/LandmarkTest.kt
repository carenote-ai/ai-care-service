package cloud.carenoteai.detect.pose

import com.google.mediapipe.tasks.components.containers.NormalizedLandmark
import java.util.Optional
import org.junit.Assert.assertEquals
import org.junit.Test

class LandmarkTest {
    @Test
    fun `MediaPipe의 z를 버리지 않고 값 그대로 옮긴다`() {
        val source = NormalizedLandmark.create(0.3f, 0.7f, -1.37f, Optional.of(0.8f), Optional.empty())
        assertEquals(Landmark(x = 0.3f, y = 0.7f, z = -1.37f, confidence = 0.8f), source.toLandmark())
    }

    @Test
    fun `신뢰도가 비어 있으면 0이다`() {
        assertEquals(0f, NormalizedLandmark.create(0.3f, 0.7f, 0.1f).toLandmark().confidence, 0f)
    }
}
