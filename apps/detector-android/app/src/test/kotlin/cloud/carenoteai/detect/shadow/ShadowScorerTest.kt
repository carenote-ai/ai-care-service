package cloud.carenoteai.detect.shadow

import cloud.carenoteai.detect.api.ShadowModelResult
import cloud.carenoteai.detect.pose.Landmark
import cloud.carenoteai.detect.pose.PoseFrame
import java.io.File
import java.util.concurrent.Executor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 섀도 창 점수(이슈 #596 할 일 4번, 명세 03 F-DET-02 "점수를 내는 방법"·"못 냈을 때") */
class ShadowScorerTest {
    private val sha = "3f9c0a1b7d2e" + "0".repeat(52)

    private class FakeSource(var sha256: String?) : ShadowModelSource {
        override fun currentSha256(): String? = sha256
        override fun currentFile(): File? = sha256?.let { File("$it.onnx") }
    }

    /** 창마다 [logits]의 다음 값을 돌려주는 가짜 모델. 받은 입력 모양을 남깁니다. */
    private class FakeRunner(private val logits: () -> Float) : ShadowModelRunner {
        val inputs = mutableListOf<Pair<Int, Int>>()
        var isClosed = false
        override fun fallLogit(features: FloatArray, frames: Int): Float {
            inputs += features.size to frames
            return logits()
        }
        override fun close() {
            isClosed = true
        }
    }

    /** 섀도 스레드 대신 그 자리에서 돌립니다. */
    private val direct = Executor { it.run() }

    private val person = List(33) { Landmark(0.5f, 0.5f, 0f, 0.9f) }

    private fun frame(atMs: Long) = PoseFrame(person, 1280, 720, atMs)

    /** 15fps로 [count]개 프레임 */
    private fun feed(scorer: ShadowScorer, count: Int, startMs: Long = 0, fps: Int = 15) {
        repeat(count) { scorer.offer(frame(startMs + it * FRAME_MS), fps) }
    }

    private fun scorer(
        source: ShadowModelSource = FakeSource(sha),
        runner: ShadowModelRunner = FakeRunner { 0f },
        windows: MutableList<ScoredWindow> = mutableListOf(),
        opened: MutableList<File> = mutableListOf(),
    ) = ShadowScorer(source, direct, historyMs = { 60_000L }, openRunner = { opened += it; runner }, onWindow = { windows += it })

    @Test
    fun `45프레임이 차면 반 초마다 창 하나를 모델 입력 1x45x110으로 넣는다`() {
        val runner = FakeRunner { 0f }
        val windows = mutableListOf<ScoredWindow>()
        val scorer = scorer(runner = runner, windows = windows)
        feed(scorer, 44)
        assertTrue(windows.isEmpty())
        feed(scorer, 15, startMs = 44 * FRAME_MS)
        // 45번째 프레임에서 첫 창, 그 뒤 0.5초 간격(15fps에서 8프레임쯤)
        assertEquals(listOf(45 * 110 to 45), runner.inputs.distinct())
        assertEquals(2, windows.size)
        assertTrue(windows[1].endMs - windows[0].endMs >= ShadowScorer.STRIDE_MS)
        assertEquals("3f9c0a1b7d2e", windows[0].version)
        assertEquals(0.5, windows[0].score, 1e-9)
    }

    @Test
    fun `점수는 로짓에 시그모이드를 적용한 값이다`() {
        val windows = mutableListOf<ScoredWindow>()
        val scorer = scorer(runner = FakeRunner { 2f }, windows = windows)
        feed(scorer, 45)
        assertEquals(1.0 / (1.0 + Math.exp(-2.0)), windows.single().score, 1e-9)
    }

    @Test
    fun `낙상 이벤트 구간 안에 든 창 중 가장 큰 점수를 싣는다`() {
        var next = -3f
        val scorer = scorer(runner = FakeRunner { next.also { next += 1f } })
        feed(scorer, 45 + 8 * 4) // 창 5개: 로짓 -3, -2, -1, 0, 1
        val all = scorer.resultFor(0, Long.MAX_VALUE)
        assertEquals("3f9c0a1b7d2e", all.version)
        assertEquals(1.0 / (1.0 + Math.exp(-1.0)), all.score!!, 1e-9)
        // 마지막 창이 끝나기 전까지만 보면 그 앞 창의 점수
        val lastEnd = (45 + 8 * 4 - 1) * FRAME_MS
        assertEquals(0.5, scorer.resultFor(0, lastEnd - 1).score!!, 1e-9)
    }

    @Test
    fun `모델이 없으면 버전과 점수 모두 null이고 모델을 열지 않는다`() {
        val opened = mutableListOf<File>()
        val scorer = scorer(source = FakeSource(null), opened = opened)
        feed(scorer, 60)
        assertEquals(ShadowModelResult(null, null), scorer.resultFor(0, Long.MAX_VALUE))
        assertTrue(opened.isEmpty())
    }

    @Test
    fun `창을 채울 좌표가 없으면 점수는 null이고 버전은 싣는다`() {
        val scorer = scorer()
        feed(scorer, 30)
        assertEquals(ShadowModelResult("3f9c0a1b7d2e", null), scorer.resultFor(0, Long.MAX_VALUE))
    }

    @Test
    fun `추론이 실패하면 그 창은 점수가 없고 예외를 밖으로 던지지 않는다`() {
        val errors = mutableListOf<Throwable>()
        val scorer = ShadowScorer(
            FakeSource(sha),
            direct,
            historyMs = { 60_000L },
            openRunner = { FakeRunner { throw IllegalStateException("추론 실패") } },
            onError = { errors += it },
        )
        feed(scorer, 60)
        assertNull(scorer.resultFor(0, Long.MAX_VALUE).score)
        assertTrue(errors.isNotEmpty())
    }

    @Test
    fun `모델 파일을 열지 못해도 예외를 밖으로 던지지 않고 같은 모델은 다시 열지 않는다`() {
        val source = FakeSource(sha)
        var opens = 0
        val scorer = ShadowScorer(source, direct, historyMs = { 60_000L }, openRunner = { opens += 1; throw UnsatisfiedLinkError("no lib") })
        feed(scorer, 45 + 8 * 3)
        assertNull(scorer.resultFor(0, Long.MAX_VALUE).score)
        assertEquals(1, opens)
        // 모델이 바뀌면 다시 열어 봄
        source.sha256 = "aaaaaaaaaaaa" + "0".repeat(52)
        feed(scorer, 8, startMs = (45 + 8 * 3) * FRAME_MS)
        assertEquals(2, opens)
    }

    @Test
    fun `발열로 추론 fps가 15보다 낮으면 창을 내지 않는다`() {
        val windows = mutableListOf<ScoredWindow>()
        val scorer = scorer(windows = windows)
        feed(scorer, 90, fps = 10)
        assertTrue(windows.isEmpty())
        assertNull(scorer.resultFor(0, Long.MAX_VALUE).score)
    }

    @Test
    fun `fps가 낮아졌다 돌아오면 창을 처음부터 다시 채운다`() {
        val windows = mutableListOf<ScoredWindow>()
        val scorer = scorer(windows = windows)
        feed(scorer, 40)
        scorer.offer(frame(40 * FRAME_MS), 10)
        feed(scorer, 44, startMs = 41 * FRAME_MS)
        assertTrue(windows.isEmpty())
        scorer.offer(frame(85 * FRAME_MS), 15)
        assertEquals(41 * FRAME_MS, windows.single().startMs)
    }

    @Test
    fun `프레임이 1초 넘게 끊기면 끊긴 좌표를 한 창에 잇지 않는다`() {
        val windows = mutableListOf<ScoredWindow>()
        val scorer = scorer(windows = windows)
        feed(scorer, 40)
        feed(scorer, 44, startMs = 40 * FRAME_MS + 2_000)
        assertTrue(windows.isEmpty())
        feed(scorer, 1, startMs = 40 * FRAME_MS + 2_000 + 44 * FRAME_MS)
        assertEquals(40 * FRAME_MS + 2_000, windows.single().startMs)
    }

    @Test
    fun `모델이 바뀌면 새 모델을 열고 이벤트에는 지금 모델의 점수만 싣는다`() {
        val source = FakeSource(sha)
        val first = FakeRunner { 3f }
        val second = FakeRunner { -3f }
        val runners = ArrayDeque(listOf(first, second))
        val scorer = ShadowScorer(source, direct, historyMs = { 60_000L }, openRunner = { runners.removeFirst() })
        feed(scorer, 45)
        source.sha256 = "aaaaaaaaaaaa" + "0".repeat(52)
        feed(scorer, 8, startMs = 45 * FRAME_MS)
        assertTrue(first.isClosed)
        val result = scorer.resultFor(0, Long.MAX_VALUE)
        assertEquals("aaaaaaaaaaaa", result.version)
        assertEquals(1.0 / (1.0 + Math.exp(3.0)), result.score!!, 1e-9)
    }

    @Test
    fun `추론이 밀리면 오래된 창을 버리고 판정 스레드를 막지 않는다`() {
        val queued = mutableListOf<Runnable>()
        val runner = FakeRunner { 0f }
        val scorer = ShadowScorer(FakeSource(sha), { queued += it }, historyMs = { 60_000L }, openRunner = { runner })
        // 섀도 스레드가 돌지 않는 동안 창 10개 분량을 넘깁니다. offer는 바로 돌아옵니다.
        feed(scorer, 45 + 8 * 9)
        assertEquals(1, queued.size)
        queued.single().run()
        assertEquals(ShadowScorer.MAX_PENDING, runner.inputs.size)
    }

    @Test
    fun `오래된 점수는 지운다`() {
        val scorer = ShadowScorer(FakeSource(sha), direct, historyMs = { 1_000L }, openRunner = { FakeRunner { 0f } })
        feed(scorer, 45 + 8 * 4)
        val firstEnd = 44 * FRAME_MS
        assertNull(scorer.resultFor(0, firstEnd).score)
    }

    private companion object {
        const val FRAME_MS = 1_000L / 15
    }
}
