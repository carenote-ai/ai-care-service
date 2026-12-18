package cloud.carenoteai.detect.live

import android.content.Context
import android.graphics.PixelFormat
import java.util.concurrent.TimeUnit
import androidx.camera.core.ImageProxy
import livekit.org.webrtc.CapturerObserver
import livekit.org.webrtc.JavaI420Buffer
import livekit.org.webrtc.SurfaceTextureHelper
import livekit.org.webrtc.VideoCapturer
import livekit.org.webrtc.VideoFrame
import livekit.org.webrtc.YuvHelper

/**
 * 감지 서비스가 연 CameraX 분석 프레임을 LiveKit에 넣는 캡처러(명세 03 F-LIVE-03 2번, 이슈 #185).
 * 카메라를 따로 열지 않습니다(CameraX 세션 하나). LiveKit이 [startCapture]로 알려 준 fps를 넘는 프레임은 버립니다.
 *
 * 직접 프레임 입력은 LiveKit 공식 문서에 없는 방식입니다. SDK의 `LocalParticipant.createVideoTrack(name, capturer, …)`와
 * WebRTC의 `VideoCapturer`·`CapturerObserver`(SDK 2.32.0, `livekit.org.webrtc`)를 씁니다. SDK 판을 올리면 실기기로 다시 확인합니다.
 *
 * [push]는 카메라 분석 스레드에서, 나머지는 LiveKit 스레드에서 불립니다. 프레임은 저장하지 않고 넘긴 뒤 바로 놓습니다.
 * 사건이 끝나 트랙을 정리하는 동안 프레임을 넣지 않게, 넣기([push])와 멈춤([stopCapture]·[dispose])은 같은 잠금 안에서 돕니다.
 */
class CameraFrameCapturer : VideoCapturer {
    private val lock = Any()

    /** [lock] 안에서만 읽고 바꿉니다. */
    private var observer: CapturerObserver? = null

    /** [lock] 안에서만 읽고 바꿉니다. */
    private var isCapturing = false

    @Volatile
    private var minIntervalNs = 0L

    /** 마지막으로 넘긴 프레임 시각. 카메라 분석 스레드에서만 씁니다. */
    private var lastFrameNs = 0L

    override fun initialize(helper: SurfaceTextureHelper?, context: Context?, observer: CapturerObserver?) {
        synchronized(lock) { this.observer = observer }
    }

    override fun startCapture(width: Int, height: Int, framerate: Int) {
        setFramerate(framerate)
        synchronized(lock) {
            isCapturing = true
            observer?.onCapturerStarted(true)
        }
    }

    override fun stopCapture() {
        synchronized(lock) {
            isCapturing = false
            observer?.onCapturerStopped()
        }
    }

    override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) = setFramerate(framerate)

    override fun dispose() {
        synchronized(lock) {
            isCapturing = false
            observer = null
        }
    }

    override fun isScreencast(): Boolean = false

    /** CameraX 분석 프레임(RGBA_8888) 하나를 I420으로 바꿔 넘깁니다. 보내는 중이 아니거나 fps를 넘으면 버립니다. */
    fun push(image: ImageProxy) = synchronized(lock) {
        val sink = observer ?: return
        if (!isCapturing || image.format != PixelFormat.RGBA_8888) return
        val now = System.nanoTime()
        if (now - lastFrameNs < minIntervalNs) return
        lastFrameNs = now
        val plane = image.planes[0]
        val width = image.width
        val height = image.height
        val buffer = JavaI420Buffer.allocate(width, height)
        // libyuv의 ABGR은 메모리에서 R, G, B, A 순서라 Android RGBA_8888과 같습니다.
        YuvHelper.ABGRToI420(plane.buffer, plane.rowStride, buffer.dataY, buffer.strideY, buffer.dataU, buffer.strideU, buffer.dataV, buffer.strideV, width, height)
        val frame = VideoFrame(buffer, image.imageInfo.rotationDegrees, now)
        try {
            sink.onFrameCaptured(frame)
        } finally {
            frame.release()
        }
    }

    private fun setFramerate(framerate: Int) {
        minIntervalNs = if (framerate > 0) NANOS_PER_SECOND / framerate else 0L
    }

    private companion object {
        val NANOS_PER_SECOND = TimeUnit.SECONDS.toNanos(1)
    }
}
