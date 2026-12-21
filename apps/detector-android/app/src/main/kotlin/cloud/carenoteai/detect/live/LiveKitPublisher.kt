package cloud.carenoteai.detect.live

import android.content.Context
import android.util.Log
import androidx.camera.core.ImageProxy
import cloud.carenoteai.detect.config.LiveVideoQuality
import cloud.carenoteai.detect.realtime.StreamInstruction
import cloud.carenoteai.detect.realtime.StreamPublisher
import io.livekit.android.ConnectOptions
import io.livekit.android.LiveKit
import io.livekit.android.events.RoomEvent
import io.livekit.android.room.Room
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.LocalVideoTrackOptions
import io.livekit.android.room.track.VideoCaptureParameter
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/**
 * 송출 지시를 받아 LiveKit 방에 들어가 감지 카메라 영상을 보냅니다(명세 03 F-LIVE-03, 이슈 #185).
 *
 * - 영상만 보냅니다. 마이크는 열지 않고(`audio = false`), 다른 참가자를 받지 않습니다(`autoSubscribe = false`). 송출 토큰도 시청 권한이 없습니다.
 * - 카메라는 LiveKit이 열지 않습니다(`video = false`). 감지 서비스의 CameraX 프레임을 [push]로 [CameraFrameCapturer]에 넣습니다.
 * - 연결 하나가 코루틴 하나입니다. 방에서 나가질 때까지 살아 있고, 끝나면 정리합니다. 다음 [publish]가 새 토큰으로 다시 들어갑니다.
 * - 저장·녹화하지 않습니다. 토큰과 방 주소는 로그에 남기지 않고 오류 이름만 남깁니다.
 *
 * [onStreaming]은 보내기 시작(참)·멈춤(거짓)을 알립니다. `DT-040`의 "지금 영상을 담당자에게 보내고 있습니다" 문구가 씁니다.
 * [quality]는 송출 화질(서버 설정 `detection.live`, 부록 B 365번)입니다. 연결을 시작할 때 한 번 읽고, 송출 중에 바뀐 값은 다음 연결부터 씁니다.
 */
class LiveKitPublisher(
    private val context: Context,
    private val quality: () -> LiveVideoQuality,
    private val onStreaming: (Boolean) -> Unit,
) : StreamPublisher {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    private class Session(val roomName: String) {
        lateinit var job: Job
        val capturer = CameraFrameCapturer()
    }

    /** 지금 연결. 잠금 안에서만 바꿉니다. */
    private var session: Session? = null

    /** 프레임을 넣을 캡처러. 카메라 분석 스레드가 읽습니다. */
    @Volatile
    private var capturer: CameraFrameCapturer? = null

    @Synchronized
    override fun publish(instruction: StreamInstruction) {
        val current = session
        if (current != null && current.roomName == instruction.roomName && current.job.isActive) return
        stopLocked()
        val next = Session(instruction.roomName)
        session = next
        capturer = next.capturer
        val videoQuality = quality()
        next.job = scope.launch { run(next, instruction, videoQuality) }
    }

    @Synchronized
    override fun stop() = stopLocked()

    /** 카메라 분석 스레드에서 프레임마다 불립니다. 보내고 있지 않으면 바로 돌아갑니다. */
    fun push(image: ImageProxy) {
        capturer?.push(image)
    }

    /** 서비스가 끝날 때 한 번 부릅니다. */
    fun shutdown() {
        stop()
        scope.cancel()
    }

    private fun stopLocked() {
        val current = session ?: return
        session = null
        capturer = null
        current.job.cancel()
    }

    private suspend fun run(session: Session, instruction: StreamInstruction, videoQuality: LiveVideoQuality) = coroutineScope {
        val room: Room = LiveKit.create(context.applicationContext)
        var track: LocalVideoTrack? = null
        // 방 끊김은 지난 이벤트가 다시 오지 않으므로 연결 전에 받기 시작합니다. 내보낸 직후 방이 지워져도 놓치지 않습니다.
        val disconnected = async(start = CoroutineStart.UNDISPATCHED) { room.events.events.first { it is RoomEvent.Disconnected } }
        try {
            room.connect(instruction.url, instruction.token, ConnectOptions(autoSubscribe = false, audio = false, video = false))
            val created = room.localParticipant.createVideoTrack(
                TRACK_NAME,
                session.capturer,
                // 화질은 서버 설정 `live.video_*`(명세 03 F-LIVE-03 7번, 부록 B 365번). 칸이 없으면 480p·15fps입니다.
                LocalVideoTrackOptions(captureParams = captureParameterOf(videoQuality)),
            )
            track = created
            created.startCapture()
            if (!room.localParticipant.publishVideoTrack(created)) throw IllegalStateException("영상 트랙을 내보내지 못함")
            markStreaming(session, true)
            // 방에서 나가질 때(방이 닫힘, 네트워크가 오래 끊김)까지 기다립니다. 잠깐 끊김은 SDK가 다시 잇습니다.
            disconnected.await()
        } catch (e: Exception) {
            if (e !is kotlinx.coroutines.CancellationException) Log.w(TAG, "영상 송출 실패: ${e.javaClass.simpleName}")
        } finally {
            disconnected.cancel()
            track?.stopCapture()
            track?.dispose()
            room.disconnect()
            room.release()
            markStreaming(session, false)
        }
    }

    /** 지금 연결의 상태만 알립니다. 다른 방으로 옮긴 뒤 앞 연결이 늦게 끝나도 표시를 끄지 않습니다. */
    private fun markStreaming(target: Session, isStreaming: Boolean) {
        synchronized(this) {
            if (isStreaming && session !== target) return
            if (!isStreaming && session != null && session !== target) return
        }
        onStreaming(isStreaming)
    }

    internal companion object {
        private const val TAG = "LiveKitPublisher"
        private const val TRACK_NAME = "camera"

        /** LiveKit 캡처 화질. 서버 설정의 가로·세로·fps를 그대로 넘깁니다. */
        fun captureParameterOf(quality: LiveVideoQuality): VideoCaptureParameter =
            VideoCaptureParameter(quality.width, quality.height, quality.fps)
    }
}
