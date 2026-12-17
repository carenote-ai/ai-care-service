package cloud.carenoteai.detect.demo

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Matrix
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import cloud.carenoteai.detect.service.DemoInput

/**
 * 시연용 영상 읽기(03 F-DET-08 2번, 05장 `DT-090`, 이슈 #162). debug 빌드에만 있습니다(src/debug, 보안 SR-21).
 *
 * 고른 영상 파일을 실제 시간대로 재생하듯 읽어, 그 시각의 프레임을 지금 추론 fps 간격으로 꺼내 [DemoInput]에 넣습니다.
 * 넣은 프레임은 감지 서비스의 카메라 분석기로 들어가 판정·전송·체인을 실제와 같은 코드로 탑니다.
 * 영상은 파일에서 읽기만 하고 복사·저장·전송하지 않습니다. 화면이 닫혀도 데모는 이어지고(`DT-040`이 "시연 모드"를 보임),
 * 영상이 끝나거나 "중지", 서버의 "데모 모드 허용" 꺼짐, 감지 서비스 멈춤이면 끝나고 카메라 입력으로 돌아갑니다(F-DET-08 5번).
 */
object DemoVideoPlayer {
    private const val TAG = "DemoVideoPlayer"
    private const val MS_PER_SECOND = 1_000L // 숫자 허용: 단위 변환
    private const val US_PER_MS = 1_000L // 숫자 허용: 단위 변환

    /** 꺼낸 프레임의 긴 변 최대 픽셀. 카메라 분석(CameraX 기본 640x480)과 비슷한 크기로 줄여 추론을 늦추지 않습니다. 설정값 아님 */
    private const val MAX_FRAME_EDGE_PX = 640 // 숫자 허용: 영상 프레임 크기 상한(계산 비용, 설정값 아님)

    /** 추론 fps를 아직 모를 때 프레임을 다시 물어보는 간격. 설정값이 아니라 기다리는 동안의 확인 간격입니다. */
    private const val WAIT_FOR_FPS_MS = 200L // 숫자 허용: fps를 기다리는 확인 간격(설정값 아님)

    /** 재생 상태. 화면 스레드가 읽습니다. */
    data class Progress(val positionMs: Long, val durationMs: Long)

    @Volatile
    private var worker: Thread? = null

    @Volatile
    var progress: Progress? = null
        private set

    /** 마지막으로 끝난 까닭. 화면이 안내에 씁니다. */
    enum class EndReason { FINISHED, STOPPED, NOT_ALLOWED, READ_FAILED }

    @Volatile
    var lastEnd: EndReason? = null
        private set

    /** `DT-090`이 둡니다. 재생 위치나 끝남이 바뀔 때 영상 읽기 스레드에서 불립니다. */
    @Volatile
    var onProgressListener: (() -> Unit)? = null

    val isPlaying: Boolean get() = worker != null

    /**
     * [uri]의 영상을 넣기 시작합니다. 허용되지 않았거나 감지 서비스가 돌지 않으면 시작하지 않고 거짓입니다.
     * 이미 넣는 중이면 그것을 멈추고 새로 시작합니다.
     */
    @Synchronized
    fun start(context: Context, uri: Uri): Boolean {
        stopWorker()
        if (!DemoInput.start()) return false
        lastEnd = null
        progress = null
        val appContext = context.applicationContext
        // 허용 꺼짐·감지 서비스 멈춤으로 데모가 끝나면 영상 읽기도 멈춥니다. 까닭은 그때의 허용 값으로 정합니다.
        DemoInput.onStopRequested = {
            if (lastEnd == null) lastEnd = if (DemoInput.isAllowed) EndReason.STOPPED else EndReason.NOT_ALLOWED
            stopWorker()
        }
        val thread = Thread({ play(appContext, uri) }, "demo-video")
        worker = thread
        thread.start()
        return true
    }

    /** "중지". 데모를 끝내고 카메라 입력으로 돌아갑니다. */
    fun stop() {
        if (worker != null && lastEnd == null) lastEnd = EndReason.STOPPED
        DemoInput.stop()
        stopWorker()
    }

    @Synchronized
    private fun stopWorker() {
        val current = worker ?: return
        worker = null
        current.interrupt()
    }

    private fun play(context: Context, uri: Uri) {
        val retriever = MediaMetadataRetriever()
        var end = EndReason.FINISHED
        try {
            retriever.setDataSource(context, uri)
            val durationMs = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
            val rotation = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
            if (durationMs == null || durationMs <= 0L) {
                end = EndReason.READ_FAILED
                return
            }
            val startedAt = SystemClock.uptimeMillis()
            while (worker === Thread.currentThread() && DemoInput.isActive) {
                val fps = DemoInput.inferenceFps
                if (fps == null || fps <= 0) {
                    Thread.sleep(WAIT_FOR_FPS_MS)
                    continue
                }
                val tickStart = SystemClock.uptimeMillis()
                val positionMs = tickStart - startedAt
                if (positionMs >= durationMs) {
                    progress = Progress(durationMs, durationMs)
                    return
                }
                progress = Progress(positionMs, durationMs)
                onProgressListener?.invoke()
                frameAt(retriever, positionMs, rotation)?.let(DemoInput::offer)
                val waitMs = MS_PER_SECOND / fps - (SystemClock.uptimeMillis() - tickStart)
                if (waitMs > 0) Thread.sleep(waitMs)
            }
        } catch (_: InterruptedException) {
            // 중지·허용 꺼짐·서비스 멈춤. 까닭은 멈춘 쪽이 이미 남겼습니다.
        } catch (e: RuntimeException) {
            // 파일을 열지 못하거나 형식이 맞지 않음. 파일 이름·경로는 남기지 않습니다.
            Log.w(TAG, "영상을 읽지 못함: ${e.javaClass.simpleName}")
            end = EndReason.READ_FAILED
        } finally {
            runCatching { retriever.release() }
            val isCurrent = synchronized(this) {
                (worker === Thread.currentThread()).also { if (it) worker = null }
            }
            // 이 스레드가 스스로 끝났으면(영상 끝, 읽기 실패) 데모를 끝내고 카메라 입력으로 돌아갑니다.
            // 다른 쪽이 멈췄거나 새 영상이 이미 시작했으면 건드리지 않습니다.
            if (isCurrent) {
                if (lastEnd == null) lastEnd = end
                DemoInput.onStopRequested = null
                DemoInput.stop()
            }
            onProgressListener?.invoke()
        }
    }

    /** [positionMs]에 가장 가까운 프레임을 줄여서 꺼내고 똑바로 세웁니다. 꺼내지 못하면 `null` */
    private fun frameAt(retriever: MediaMetadataRetriever, positionMs: Long, rotation: Int): Bitmap? {
        val frame = retriever.getScaledFrameAtTime(
            positionMs * US_PER_MS,
            MediaMetadataRetriever.OPTION_CLOSEST,
            MAX_FRAME_EDGE_PX,
            MAX_FRAME_EDGE_PX,
        ) ?: return null
        return upright(frame, rotation)
    }

    /**
     * 기기에 따라 꺼낸 프레임에 회전 정보가 이미 반영돼 있기도 하고 아니기도 합니다.
     * 회전이 90·270도인데 프레임이 가로로 길면(폰 세로 촬영 영상이 저장 방향 그대로 나옴) 돌립니다.
     */
    private fun upright(frame: Bitmap, rotation: Int): Bitmap {
        val normalized = ((rotation % 360) + 360) % 360
        if (normalized == 0) return frame
        val needsTurn = when (normalized) {
            90, 270 -> frame.width > frame.height
            // 180도는 가로·세로로 알 수 없어, 꺼낸 프레임에 이미 반영됐다고 보고 그대로 둡니다(PR 본문 "실행하지 못한 검증").
            else -> false
        }
        if (!needsTurn) return frame
        val matrix = Matrix().apply { postRotate(normalized.toFloat()) }
        return Bitmap.createBitmap(frame, 0, 0, frame.width, frame.height, matrix, true)
    }
}
