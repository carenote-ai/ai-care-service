package cloud.carenoteai.detect.shadow

import cloud.carenoteai.detect.api.ShadowModelResult
import cloud.carenoteai.detect.pose.Landmark
import cloud.carenoteai.detect.pose.PoseFrame
import java.io.File
import java.util.concurrent.Executor

/** 섀도 모델 파일을 주는 곳. [ShadowModelStore]가 구현합니다. */
interface ShadowModelSource {
    /** 지금 쓰는 모델 파일의 SHA-256. 없으면 `null` */
    fun currentSha256(): String?

    /** 지금 쓰는 모델 파일. 없으면 `null` */
    fun currentFile(): File?
}

/** 낙상 이벤트에 싣는 섀도 결과를 주는 곳([ActiveDetection][cloud.carenoteai.detect.service.ActiveDetection]이 부름). */
fun interface ShadowScores {
    /** 프레임 시각 [fromMs]~[toMs](낙상 이벤트 `clip`의 처음과 끝) 안에 든 창 점수 중 가장 큰 값. */
    fun resultFor(fromMs: Long, toMs: Long): ShadowModelResult

    /** 규칙 낙상 후보가 있는 프레임마다 부릅니다(기록 전용 메시지의 "후보 없음" 조건). 판정 결과는 바꾸지 않습니다. */
    fun onRuleCandidate(atMs: Long) {}
}

/** 점수를 낸 창 하나. 시각은 프레임 시계([PoseFrame.timestampMs])입니다. */
data class ScoredWindow(val startMs: Long, val endMs: Long, val version: String, val score: Double)

/**
 * 감지 앱의 섀도 낙상 모델(명세 03 F-DET-02, 이슈 #596). 기록용이고 경보·의심 점수·119·서버 재계산에 쓰지 않습니다.
 *
 * - 판정 스레드는 [offer]로 프레임을 넘기기만 합니다(좌표 복사와 목록 추가). 추론은 [executor](섀도 전용 스레드 하나)에서 하므로 판정 주기를 늦추지 않습니다.
 * - 최근 [WINDOW_FRAMES]개(15fps 3초)가 차면 [STRIDE_MS](0.5초)마다 창 하나를 추론해 점수(시그모이드, 0~1)를 남깁니다(명세 "점수를 내는 방법").
 * - 추론이 밀리면 오래된 창을 버리고([MAX_PENDING]) 판정을 우선합니다. 그 구간은 점수가 없어 이벤트에 `null`이 실릴 수 있습니다.
 * - 추론 fps가 [MODEL_FPS]보다 낮으면(발열, `device.thermal_fps_steps`) 창을 버리고 점수를 내지 않습니다. 낮은 fps의 좌표를 늘려 넣지 않습니다(명세 "못 냈을 때").
 * - 프레임 사이가 [MAX_GAP_MS]보다 길게 끊기면(카메라 재시작, 시연 입력 전환) 창을 새로 채웁니다. 끊긴 좌표를 한 창에 잇지 않기 위함입니다.
 * - 모델 파일이 바뀌면 다음 창부터 새 파일을 엽니다. 이벤트에는 지금 모델로 낸 점수만 싣습니다.
 * - 추론에 실패하면 그 창은 점수가 없습니다. 판정과 전송은 그대로입니다.
 *
 * 창 점수가 나올 때마다 [onWindow]를 섀도 스레드에서 부릅니다(기록 전용 메시지, [ShadowRecordGate]).
 */
class ShadowScorer(
    private val source: ShadowModelSource,
    private val executor: Executor,
    /** 낙상 이벤트의 `clip` 구간을 덮도록 점수를 남겨 둘 시간(밀리초). 설정이 바뀔 수 있어 부를 때마다 읽습니다. */
    private val historyMs: () -> Long,
    private val openRunner: (File) -> ShadowModelRunner = ::OnnxShadowModelRunner,
    private val onWindow: (ScoredWindow) -> Unit = {},
    /** 규칙 낙상 후보가 있는 프레임 시각([ShadowScores.onRuleCandidate]). 기록 전용 메시지의 "후보 없음" 조건에 씁니다. */
    private val onCandidate: (Long) -> Unit = {},
    private val onError: (Throwable) -> Unit = {},
) : ShadowScores {
    private class Frame(val atMs: Long, val landmarks: List<Landmark>)

    private class Pending(val frames: List<Frame>)

    // ── 판정 스레드와 섀도 스레드가 같이 보는 값(lock) ──
    private val lock = Any()
    private val frames = ArrayDeque<Frame>()
    private var nextWindowAtMs = Long.MIN_VALUE
    private val pending = ArrayDeque<Pending>()
    private var isDraining = false
    private val history = ArrayDeque<ScoredWindow>()

    // ── 섀도 스레드만 보는 값 ──
    private var runner: ShadowModelRunner? = null
    private var runnerSha256: String? = null
    /** 열지 못한 모델. 같은 모델을 창마다 다시 열지 않고, 모델이 바뀌면 다시 엽니다. */
    private var failedSha256: String? = null
    private var isClosed = false

    /** 판정 스레드에서 프레임마다 부릅니다. [inferenceFps]는 지금 추론 fps입니다(발열로 낮췄으면 낮춘 값). */
    fun offer(frame: PoseFrame, inferenceFps: Int) {
        val shouldDrain = synchronized(lock) {
            val last = frames.lastOrNull()
            if (inferenceFps < MODEL_FPS || (last != null && frame.timestampMs - last.atMs > MAX_GAP_MS) || (last != null && frame.timestampMs <= last.atMs)) {
                frames.clear()
                nextWindowAtMs = Long.MIN_VALUE
                if (inferenceFps < MODEL_FPS) return
            }
            frames.addLast(Frame(frame.timestampMs, frame.landmarks.toList()))
            while (frames.size > WINDOW_FRAMES) frames.removeFirst()
            if (frames.size < WINDOW_FRAMES || frame.timestampMs < nextWindowAtMs) return
            nextWindowAtMs = frame.timestampMs + STRIDE_MS
            pending.addLast(Pending(frames.toList()))
            while (pending.size > MAX_PENDING) pending.removeFirst()
            if (isDraining) false else true.also { isDraining = true }
        }
        if (shouldDrain) executor.execute(::drain)
    }

    private fun drain() {
        while (true) {
            val next = synchronized(lock) {
                pending.removeFirstOrNull() ?: run {
                    isDraining = false
                    null
                }
            } ?: return
            score(next)?.let { window ->
                synchronized(lock) {
                    history.addLast(window)
                    val keepFrom = window.endMs - historyMs()
                    while (history.isNotEmpty() && history.first().endMs < keepFrom) history.removeFirst()
                }
                onWindow(window)
            }
        }
    }

    /** 창 하나의 점수. 모델이 없거나 실패하면 `null` */
    private fun score(window: Pending): ScoredWindow? {
        if (isClosed) return null
        return try {
            val sha256 = source.currentSha256()
            val current = runnerFor(sha256) ?: return null
            val features = ShadowFeatures.extract(window.frames.map { it.landmarks })
            val score = ShadowModelRunner.sigmoid(current.fallLogit(features, window.frames.size))
            if (!score.isFinite()) return null
            ScoredWindow(window.frames.first().atMs, window.frames.last().atMs, versionOf(sha256!!), score)
        } catch (e: Exception) {
            onError(e)
            null
        } catch (e: LinkageError) {
            // ONNX Runtime 네이티브 라이브러리가 없는 기기(x86 에뮬레이터, app/build.gradle.kts packaging)도 판정은 그대로 합니다.
            onError(e)
            null
        }
    }

    private fun runnerFor(sha256: String?): ShadowModelRunner? {
        if (sha256 == runnerSha256 && runner != null) return runner
        runner?.close()
        runner = null
        runnerSha256 = null
        val file = source.currentFile() ?: return null
        if (sha256 == null || sha256 == failedSha256) return null
        failedSha256 = sha256
        return openRunner(file).also {
            runner = it
            runnerSha256 = sha256
            failedSha256 = null
        }
    }

    override fun resultFor(fromMs: Long, toMs: Long): ShadowModelResult {
        val version = source.currentSha256()?.let(::versionOf) ?: return ShadowModelResult(null, null)
        val best = synchronized(lock) {
            history.filter { it.version == version && it.startMs >= fromMs && it.endMs <= toMs }.maxOfOrNull { it.score }
        }
        return ShadowModelResult(version, best)
    }

    override fun onRuleCandidate(atMs: Long) = onCandidate(atMs)

    /** 감지를 멈출 때 부릅니다. 모델을 닫고 남은 창을 버립니다. */
    fun close() {
        synchronized(lock) {
            pending.clear()
            frames.clear()
        }
        executor.execute {
            isClosed = true
            runner?.close()
            runner = null
            runnerSha256 = null
        }
    }

    companion object {
        // 아래 셋은 모델의 성질(15fps로 학습한 45프레임 창)이라 설정값이 아닙니다(#805, `reports/fps_experiment.md`).
        const val MODEL_FPS = 15 // 숫자 허용: 모델을 학습한 fps
        const val WINDOW_FRAMES = 45 // 숫자 허용: 15fps 3초, 모델 입력 [1, 45, 110]
        const val STRIDE_MS = 500L // 숫자 허용: 창 간격 0.5초(명세 03 F-DET-02 "점수를 내는 방법")

        /** 프레임 사이가 이보다 길면 창을 새로 채웁니다. 15fps 한 프레임(67ms)의 15배쯤으로, 프레임 몇 개가 빠지는 정도는 잇습니다. */
        const val MAX_GAP_MS = 1_000L // 숫자 허용: 명세에 없는 구현 값(PR 본문 "확인이 필요한 점")

        /** 밀린 창은 이만큼만 두고 오래된 것을 버립니다(추론이 판정을 따라가지 못할 때). */
        const val MAX_PENDING = 4 // 숫자 허용: 명세에 없는 구현 값(2초 분량)

        private const val VERSION_LENGTH = 12 // 숫자 허용: 모델 버전은 SHA-256 앞 12자(명세 03 F-DET-02, ShadowModelStore와 같음)

        fun versionOf(sha256: String): String = sha256.take(VERSION_LENGTH)
    }
}
