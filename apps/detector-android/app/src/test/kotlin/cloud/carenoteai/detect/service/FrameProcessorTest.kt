package cloud.carenoteai.detect.service

import cloud.carenoteai.detect.judge.Doll
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.judge.SceneBuilder
import cloud.carenoteai.detect.outbox.EPOCH_OFFSET_MS
import cloud.carenoteai.detect.pose.PoseFrame
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 이슈 #661 지킬 것: 스켈레톤 보기를 켜도 꺼도, 같은 입력에서 판정 결과와 이벤트 전송(전송 시각)이 같아야 합니다.
 * 전송 시각은 [FrameProcessor]가 낙상을 넘기는 프레임과 그때의 기기 시각으로 정해지므로 둘을 함께 견줍니다.
 */
class FrameProcessorTest {
    private val frames: List<PoseFrame> = SceneBuilder(15.0).apply {
        hold(Doll.STANDING, 12.0)
        move(Doll.FLOOR, 0.6)
        hold(Doll.FLOOR, 40.0)
        hold(Doll.STANDING, 5.0)
        move(Doll.FLOOR, 0.6)
        hold(Doll.FLOOR, 40.0)
    }.frames

    /** 프레임마다 낙상이 넘어갔는지와, 넘어간 이벤트의 본문(무작위 `eventId`는 뺌)·만든 시각 */
    private fun run(preview: SkeletonPreview, toggleEvery: Int? = null): List<String?> {
        val active = ActiveDetection(settingsWith("a1b2c3d4e5f6"))
        val sent = mutableListOf<String?>()
        var current: String? = null
        val processor = FrameProcessor({ active }, preview) { event ->
            val body = JSONObject(event.body).apply { remove("eventId") }
            current = "${event.createdAtEpochMs} $body"
        }
        frames.forEachIndexed { index, frame ->
            if (toggleEvery != null && index % toggleEvery == 0) {
                if (preview.isAttached) preview.detach() else preview.attach { preview.take() }
            }
            current = null
            processor.onFrame(frame, EPOCH_OFFSET_MS + frame.timestampMs, frame.timestampMs)
            sent += current
        }
        return sent
    }

    @Test
    fun `스켈레톤 보기를 켜도 끄도 같은 프레임에서 같은 낙상 이벤트를 넘긴다`() {
        val off = run(SkeletonPreview(1_000))
        assertEquals(2, off.count { it != null })

        val on = SkeletonPreview(1_000).also { it.attach { } }
        assertEquals(off, run(on))
        assertTrue(on.take() != null)

        assertEquals(off, run(SkeletonPreview(1_000), toggleEvery = 7))
    }

    @Test
    fun `판정할 설정이 없으면 스켈레톤 보기에도 넘기지 않는다`() {
        val preview = SkeletonPreview(1_000).also { it.attach { } }
        FrameProcessor({ null }, preview) { error("낙상이 나오면 안 됨") }.onFrame(frames.first(), EPOCH_OFFSET_MS, 0)
        assertEquals(null, preview.take())
    }

    @Test
    fun `사건 모드 좌표 전송은 판정이 끝난 프레임과 자세를 받고 낙상 판정은 그대로다 (#122)`() {
        val off = run(SkeletonPreview(1_000))
        val active = ActiveDetection(settingsWith("a1b2c3d4e5f6"))
        val judged = mutableListOf<Posture?>()
        var falls = 0
        val processor = FrameProcessor({ active }, SkeletonPreview(1_000), onJudged = { _, posture -> judged += posture }) { falls++ }
        frames.forEach { processor.onFrame(it, EPOCH_OFFSET_MS + it.timestampMs, it.timestampMs) }
        assertEquals(frames.size, judged.size)
        assertTrue(judged.contains(Posture.LYING))
        assertEquals(off.count { it != null }, falls)
    }
}
