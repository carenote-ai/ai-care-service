package cloud.carenoteai.detect.live

import cloud.carenoteai.detect.config.DeviceConfig
import cloud.carenoteai.detect.config.LiveVideoQuality
import cloud.carenoteai.detect.config.contractResponse
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

// 영상 송출 화질 (명세 03 F-LIVE-03 7번, 06장 3-9, 부록 B 365번, 이슈 #1019). LiveKit 연결 없이 화질을 정하는 부분만 봅니다.
class LiveKitPublisherTest {
    @Test
    fun `서버 설정의 가로·세로·fps로 캡처 화질을 정한다`() {
        val detection = contractResponse().getJSONObject("data").getJSONObject("detection")
        detection.put("live", JSONObject().put("videoWidth", 320).put("videoHeight", 240).put("videoFps", 10))
        val params = LiveKitPublisher.captureParameterOf(LiveVideoQuality.of(DeviceConfig.fromDetection(detection)))
        assertEquals(listOf(320, 240, 10), listOf(params.width, params.height, params.maxFps))
    }

    @Test
    fun `설정을 아직 받지 못했거나 칸이 없는 응답이면 640·480·15로 보낸다`() {
        val none = LiveKitPublisher.captureParameterOf(LiveVideoQuality.of(null))
        assertEquals(listOf(640, 480, 15), listOf(none.width, none.height, none.maxFps))

        val detection = contractResponse().getJSONObject("data").getJSONObject("detection")
        detection.remove("live")
        val old = LiveKitPublisher.captureParameterOf(LiveVideoQuality.of(DeviceConfig.fromDetection(detection)))
        assertEquals(listOf(640, 480, 15), listOf(old.width, old.height, old.maxFps))
    }
}
