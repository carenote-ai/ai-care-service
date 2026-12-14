package cloud.carenoteai.detect.service

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.PowerManager
import android.util.Log
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.config.InvalidDeviceConfigException
import cloud.carenoteai.detect.judge.FallDetection
import cloud.carenoteai.detect.judge.FallJudge
import cloud.carenoteai.detect.pose.PoseAnalyzer
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * 상시 감지 서비스(F-DEV-07). 포그라운드 서비스(카메라)로 돌고 상태 표시줄에 "돌봄 진행 중"을 고정합니다.
 * - 화면이 꺼져도 CPU가 멈추지 않게 부분 wake lock을 잡습니다. 카메라는 이 서비스의 생명주기에 묶입니다.
 * - 앱 프로세스가 죽으면 시스템이 다시 시작하게 `START_STICKY`를 돌려줍니다. 다시 시작할 때 포그라운드 서비스를 열 수 없으면
 *   (Android 14+의 백그라운드 시작 제한) 눌러서 다시 시작하는 알림을 띄웁니다.
 * - 프레임마다 자세와 낙상을 판정합니다([FallJudge], #111).
 * - 영상은 저장하지 않습니다. 낙상 이벤트 전송(#112), 활동 요약(#113), heartbeat(#118), WebSocket(#101)은 기기 등록(계약 PR) 뒤 이 서비스에 붙습니다.
 */
class DetectionService : LifecycleService() {
    private val cameraExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private var analyzer: PoseAnalyzer? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        if (!DetectionState(this).isDetectionStarted) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (!startInForeground()) {
            DetectionNotifications.showRestartNeeded(this)
            stopSelf()
            return START_NOT_STICKY
        }
        DetectionNotifications.clearRestartNeeded(this)
        acquireWakeLock()
        startCamera()
        DetectionStatus.isServiceRunning = true
        return START_STICKY
    }

    // API 28·29에서는 ServiceCompat이 서비스 종류 값을 쓰지 않습니다.
    @SuppressLint("InlinedApi")
    private fun startInForeground(): Boolean = try {
        ServiceCompat.startForeground(
            this,
            DetectionNotifications.RUNNING_NOTIFICATION_ID,
            DetectionNotifications.running(this),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA,
        )
        true
    } catch (e: IllegalStateException) {
        // ForegroundServiceStartNotAllowedException(API 31+)은 IllegalStateException입니다.
        Log.w(TAG, "포그라운드 서비스를 시작하지 못함: ${e.javaClass.simpleName}")
        false
    } catch (e: SecurityException) {
        Log.w(TAG, "카메라 포그라운드 서비스 권한 없음")
        false
    }

    private fun startCamera() {
        if (analyzer != null) {
            return
        }
        val (config, rules) = try {
            DeviceConfigRepository(this).let { it.current() to it.rules() }
        } catch (e: InvalidDeviceConfigException) {
            // 설정이 없으면 감지를 시작하지 않습니다(이슈 #96 할 일 8번). 연결 오류 표시는 감지 화면이 합니다.
            Log.w(TAG, "감지 설정을 읽지 못함")
            stopSelf()
            return
        }
        val fallJudge = FallJudge(rules)
        val poseAnalyzer = PoseAnalyzer(this, config.inferenceFps) { frame ->
            DetectionStatus.onPose(frame)
            fallJudge.onFrame(frame)?.fall?.let(::onFallConfirmed)
        }
        analyzer = poseAnalyzer
        val providerFuture = ProcessCameraProvider.getInstance(this)
        providerFuture.addListener({
            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888)
                .build()
                .also { it.setAnalyzer(cameraExecutor, poseAnalyzer) }
            try {
                val provider = providerFuture.get()
                provider.unbindAll()
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, analysis)
            } catch (e: Exception) {
                // 카메라 열기 실패는 heartbeat의 isCameraOk(#118)로 서버에 알립니다.
                Log.w(TAG, "카메라를 열지 못함: ${e.javaClass.simpleName}")
            }
        }, ContextCompat.getMainExecutor(this))
    }

    /** 낙상이 확정되면 한 번 불립니다. 서버로 보내는 일은 #112가 여기에 붙입니다(`FallDetection.toPayload`). 좌표는 로그에 남기지 않습니다. */
    private fun onFallConfirmed(fall: FallDetection) {
        Log.i(TAG, "낙상 확정: 점수 ${fall.score}")
    }

    // 감지 폰은 충전기에 꽂아 두고 상시 돌리므로 시간 제한 없이 잡고, 서비스가 끝날 때 놓습니다.
    @SuppressLint("WakelockTimeout")
    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) {
            return
        }
        val lock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG)
        lock.setReferenceCounted(false)
        lock.acquire()
        wakeLock = lock
    }

    override fun onDestroy() {
        DetectionStatus.isServiceRunning = false
        super.onDestroy()
        val current = analyzer
        analyzer = null
        // 남은 분석이 끝난 뒤 모델을 닫습니다.
        cameraExecutor.execute { current?.close() }
        cameraExecutor.shutdown()
        wakeLock?.takeIf { it.isHeld }?.release()
        wakeLock = null
    }

    companion object {
        private const val TAG = "DetectionService"
        private const val WAKE_LOCK_TAG = "carenote:detection"

        /** 화면이 보이는 동안(설치 완료, 감지 화면) 부릅니다. 카메라 포그라운드 서비스는 앱이 보일 때만 시작할 수 있습니다. */
        fun start(context: Context) {
            ContextCompat.startForegroundService(context, Intent(context, DetectionService::class.java))
        }
    }
}
