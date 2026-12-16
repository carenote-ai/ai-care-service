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

/**
 * CameraX 프레임을 MediaPipe Pose Landmarker(LIVE_STREAM)에 넘겨 관절 좌표를 얻습니다.
 * 프레임은 [FrameThrottle]로 설정의 추론 fps만 넘기고, 영상은 어디에도 저장하지 않습니다(이슈 #96 하지 말 것).
 * 신뢰도 기준값은 따로 정하지 않고 MediaPipe 기본값을 씁니다(설정 키가 없음, PR 본문).
 * 넘긴 프레임마다 평균 밝기(0~255)를 재어 [onLuma]로 알립니다. heartbeat의 `isTooDark`에 씁니다(#118). 밝기 값만 넘기고 영상은 남기지 않습니다.
 */
class PoseAnalyzer(
    context: Context,
    inferenceFps: Int,
    private val onLuma: (luma: Double, uptimeMs: Long) -> Unit = { _, _ -> },
    private val onPose: (PoseFrame) -> Unit,
) : ImageAnalysis.Analyzer, AutoCloseable {

    private val throttle = FrameThrottle(inferenceFps)

    private val landmarker: PoseLandmarker = PoseLandmarker.createFromOptions(
        context,
        PoseLandmarker.PoseLandmarkerOptions.builder()
            .setBaseOptions(BaseOptions.builder().setModelAssetPath(MODEL_ASSET).build())
            .setRunningMode(RunningMode.LIVE_STREAM)
            .setResultListener { result, input ->
                val person = result.landmarks().firstOrNull().orEmpty()
                warnIfVisibilityMissing(person.isNotEmpty() && person.any { !it.visibility().isPresent })
                onPose(
                    PoseFrame(
                        landmarks = person.map { Landmark(it.x(), it.y(), it.visibility().orElse(0f)) },
                        imageWidth = input.width,
                        imageHeight = input.height,
                        timestampMs = result.timestampMs(),
                    ),
                )
            }
            .setErrorListener { e -> Log.w(TAG, "자세 추정 실패: ${e.javaClass.simpleName}") }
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

    override fun analyze(image: ImageProxy) {
        image.use {
            val now = SystemClock.uptimeMillis()
            if (!throttle.shouldProcess(now)) {
                return
            }
            val bitmap = it.toBitmap()
            onLuma(meanLuma(bitmap), now)
            val upright = rotate(bitmap, it.imageInfo.rotationDegrees)
            landmarker.detectAsync(BitmapImageBuilder(upright).build(), now)
        }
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
        landmarker.close()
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
