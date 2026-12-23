package cloud.carenoteai.detect.pose

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Matrix
import android.os.SystemClock
import android.util.Log
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import com.google.mediapipe.framework.image.BitmapImageBuilder
import com.google.mediapipe.tasks.core.BaseOptions
import com.google.mediapipe.tasks.vision.core.RunningMode
import com.google.mediapipe.tasks.vision.poselandmarker.PoseLandmarker
import java.util.concurrent.atomic.AtomicBoolean

/**
 * CameraX 프레임을 MediaPipe Pose Landmarker(LIVE_STREAM)에 넘겨 관절 좌표를 얻습니다.
 * 프레임은 [FrameThrottle]로 설정의 추론 fps만 넘기고, 영상은 어디에도 저장하지 않습니다(이슈 #96 하지 말 것).
 * 신뢰도 기준값은 따로 정하지 않고 MediaPipe 기본값을 씁니다(설정 키가 없음, PR 본문).
 * 넘긴 프레임마다 평균 밝기(0~255)를 재어 [onLuma]로 알립니다. heartbeat의 `isTooDark`에 씁니다(#118). 밝기 값만 넘기고 영상은 남기지 않습니다.
 * 시연용 영상 입력(`DT-090`, #162)은 [analyzeBitmap]으로 같은 모델·같은 결과 경로에 프레임을 넣습니다. 그동안 [isCameraPaused]가 참이라 카메라 프레임은 버립니다.
 * 실시간 영상(#185)은 같은 카메라 프레임을 추론 fps로 거르기 전에 [onCameraFrame]으로 넘깁니다(CameraX 세션 하나, F-LIVE-03 2번). 받는 쪽은 프레임을 붙잡지 않고 그 자리에서 씁니다.
 * MediaPipe LIVE_STREAM은 시각이 늘어나야 하므로, 카메라와 영상 프레임 모두 같은 실행기(카메라 분석 스레드)에서 부르고 [lastTimestampMs]보다 큰 시각만 넣습니다.
 * 분석 중 오류로 앱이 종료되면 낙상을 놓치므로 여기에서 막습니다. MediaPipe는 한 번 오류가 나면 같은 모델로 이어 갈 수 없어,
 * 추론 오류는 프레임을 더 넣지 않고 [onFailed]로 알려 부르는 쪽이 분석기를 새로 만듭니다. 결과 처리 오류는 [onResultError]로 알리고 다음 프레임을 계속합니다.
 */
class PoseAnalyzer(
    context: Context,
    inferenceFps: Int,
    private val isCameraPaused: () -> Boolean = { false },
    private val onLuma: (luma: Double, uptimeMs: Long) -> Unit = { _, _ -> },
    private val onCameraFrame: (ImageProxy) -> Unit = {},
    private val onFailed: (Exception) -> Unit = { e -> Log.w(TAG, "자세 분석 멈춤: ${e.javaClass.simpleName}") },
    private val onResultError: (Exception) -> Unit = { e -> Log.w(TAG, "자세 결과 처리 실패: ${e.javaClass.simpleName}") },
    private val onPose: (PoseFrame) -> Unit,
) : ImageAnalysis.Analyzer, AutoCloseable {

    private val throttle = FrameThrottle(inferenceFps)

    private val landmarker: PoseLandmarker = PoseLandmarker.createFromOptions(
        context,
        PoseLandmarker.PoseLandmarkerOptions.builder()
            .setBaseOptions(BaseOptions.builder().setModelAssetPath(MODEL_ASSET).build())
            .setRunningMode(RunningMode.LIVE_STREAM)
            .setResultListener { result, input ->
                try {
                    val person = result.landmarks().firstOrNull().orEmpty()
                    warnIfVisibilityMissing(person.isNotEmpty() && person.any { !it.visibility().isPresent })
                    onPose(
                        PoseFrame(
                            landmarks = person.map { it.toLandmark() },
                            imageWidth = input.width,
                            imageHeight = input.height,
                            timestampMs = result.timestampMs(),
                        ),
                    )
                } catch (e: Exception) {
                    onResultError(e)
                }
            }
            .setErrorListener { e -> fail(e) }
            .build(),
    )

    private var isVisibilityMissing = false

    /**
     * 신뢰도(visibility)가 비어 있으면 0으로 읽혀 자세가 `UNKNOWN`이 되고 낙상을 판정하지 못합니다.
     * 조용히 꺼지지 않게, 비기 시작할 때와 다시 채워질 때 한 번씩 남깁니다(좌표는 남기지 않음). heartbeat에 싣는 것은 #118입니다.
     */
    private fun warnIfVisibilityMissing(isMissing: Boolean) {
        if (isMissing == isVisibilityMissing) {
            return
        }
        isVisibilityMissing = isMissing
        if (isMissing) Log.w(TAG, "관절 신뢰도 값이 없습니다. 자세를 판정하지 못합니다.") else Log.i(TAG, "관절 신뢰도 값이 다시 들어옵니다.")
    }

    private var lastTimestampMs = Long.MIN_VALUE

    /** 닫았거나 추론 오류가 나서 프레임을 더 받지 않는지. 닫은 뒤 늦게 온 프레임을 닫힌 모델에 넣지 않게 합니다. */
    private val isStopped = AtomicBoolean(false)

    /** 추론 오류를 한 번만 알립니다. 오류 뒤에 이어지는 오류와 닫는 중의 오류는 알리지 않습니다. */
    private fun fail(e: Exception) {
        if (isStopped.compareAndSet(false, true)) onFailed(e)
    }

    override fun analyze(image: ImageProxy) {
        image.use {
            if (isStopped.get() || isCameraPaused()) {
                return
            }
            try {
                onCameraFrame(it)
            } catch (e: Exception) {
                // 영상 쪽 오류가 자세 분석을 끊지 않게 합니다(자세 분석이 먼저, 03 F-DET-07·F-LIVE-04).
                Log.w(TAG, "영상 프레임 넘기기 실패: ${e.javaClass.simpleName}")
            }
            val now = SystemClock.uptimeMillis()
            if (now <= lastTimestampMs || !throttle.shouldProcess(now)) {
                return
            }
            try {
                val bitmap = it.toBitmap()
                detect(rotate(bitmap, it.imageInfo.rotationDegrees), bitmap, now)
            } catch (e: Exception) {
                fail(e)
            }
        }
    }

    /**
     * 똑바로 세운 프레임 하나를 넣습니다(시연용 영상 입력, #162). 카메라 분석과 같은 스레드에서 불러야 합니다.
     * 추론 fps를 넘기거나 시각이 앞 프레임보다 크지 않으면 버리고 거짓입니다.
     */
    fun analyzeBitmap(upright: Bitmap): Boolean {
        val now = SystemClock.uptimeMillis()
        if (isStopped.get() || now <= lastTimestampMs || !throttle.shouldProcess(now)) {
            return false
        }
        return try {
            detect(upright, upright, now)
            true
        } catch (e: Exception) {
            fail(e)
            false
        }
    }

    private fun detect(upright: Bitmap, lumaSource: Bitmap, now: Long) {
        lastTimestampMs = now
        onLuma(meanLuma(lumaSource), now)
        landmarker.detectAsync(BitmapImageBuilder(upright).build(), now)
    }

    /** 다음 프레임부터 [fps]로 추론합니다(발열 단계, #118). */
    fun setInferenceFps(fps: Int) {
        throttle.setFps(fps)
    }

    /** 격자로 고른 점의 밝기(ITU-R BT.601 가중치) 평균. 모든 화소를 읽지 않아 추론을 늦추지 않습니다. */
    private fun meanLuma(bitmap: Bitmap): Double {
        var sum = 0.0
        var count = 0
        for (gy in 0 until LUMA_GRID) {
            val y = (bitmap.height - 1) * gy / (LUMA_GRID - 1)
            for (gx in 0 until LUMA_GRID) {
                val pixel = bitmap.getPixel((bitmap.width - 1) * gx / (LUMA_GRID - 1), y)
                sum += LUMA_R * Color.red(pixel) + LUMA_G * Color.green(pixel) + LUMA_B * Color.blue(pixel)
                count++
            }
        }
        return if (count > 0) sum / count else 0.0
    }

    override fun close() {
        isStopped.set(true)
        try {
            landmarker.close()
        } catch (e: RuntimeException) {
            // 오류가 난 모델은 닫을 때 같은 오류를 다시 던집니다.
            Log.w(TAG, "자세 모델 닫기 실패: ${e.javaClass.simpleName}")
        }
    }

    private fun rotate(bitmap: Bitmap, degrees: Int): Bitmap {
        if (degrees == 0) {
            return bitmap
        }
        val matrix = Matrix().apply { postRotate(degrees.toFloat()) }
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    }

    companion object {
        /** 빌드 때 받아 assets에 넣는 모델(app/build.gradle.kts의 downloadPoseModel) */
        const val MODEL_ASSET = "pose_landmarker_full.task"
        private const val TAG = "PoseAnalyzer"
        private const val LUMA_GRID = 32 // 숫자 허용: 밝기를 재는 격자 한 변의 점 수(계산 비용, 설정값 아님)
        private const val LUMA_R = 0.299 // 숫자 허용: BT.601 밝기 가중치(공식)
        private const val LUMA_G = 0.587 // 숫자 허용: BT.601 밝기 가중치(공식)
        private const val LUMA_B = 0.114 // 숫자 허용: BT.601 밝기 가중치(공식)
    }
}
