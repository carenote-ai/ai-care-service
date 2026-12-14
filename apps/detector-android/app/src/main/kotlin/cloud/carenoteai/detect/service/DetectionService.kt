package cloud.carenoteai.detect.service

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import cloud.carenoteai.detect.BuildConfig
import cloud.carenoteai.detect.api.DeviceEventApi
import cloud.carenoteai.detect.api.EventSendResult
import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.config.InvalidDeviceConfigException
import cloud.carenoteai.detect.judge.FallDetection
import cloud.carenoteai.detect.judge.FallJudge
import cloud.carenoteai.detect.outbox.EventOutbox
import cloud.carenoteai.detect.outbox.EventSender
import cloud.carenoteai.detect.outbox.KeystoreSealer
import cloud.carenoteai.detect.outbox.SingleThreadEventScheduler
import cloud.carenoteai.detect.pages.DT020RegisterActivity
import cloud.carenoteai.detect.pose.PoseAnalyzer
import cloud.carenoteai.detect.storage.DeviceCredentialStore
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * 상시 감지 서비스(F-DEV-07). 포그라운드 서비스(카메라)로 돌고 상태 표시줄에 "돌봄 진행 중"을 고정합니다.
 * - 화면이 꺼져도 CPU가 멈추지 않게 부분 wake lock을 잡습니다. 카메라는 이 서비스의 생명주기에 묶입니다.
 * - 앱 프로세스가 죽으면 시스템이 다시 시작하게 `START_STICKY`를 돌려줍니다. 다시 시작할 때 포그라운드 서비스를 열 수 없으면
 *   (Android 14+의 백그라운드 시작 제한) 눌러서 다시 시작하는 알림을 띄웁니다.
 * - 프레임마다 자세와 낙상을 판정합니다([FallJudge], #111).
 * - 확정한 낙상은 바로 서버로 보내고, 실패하면 암호화 보관함에 두었다가 다시 보냅니다([EventSender], #112).
 *   401 `DEVICE_TOKEN_REVOKED`를 받으면 감지를 멈추고 다시 등록 화면(`DT-020`)을 엽니다(02 F-DEV-05).
 * - 영상은 저장하지 않습니다. 활동 요약(#113), heartbeat(#118), WebSocket(#101)은 뒤 이슈가 이 서비스에 붙입니다.
 */
class DetectionService : LifecycleService() {
    private val cameraExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private var analyzer: PoseAnalyzer? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var eventSender: EventSender? = null
    private var configVersion: String? = null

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
        configVersion = DeviceConfigRepository(this).configVersion()
        startEventSender()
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

    /** 서비스가 켜질 때 한 번 만들고, 지난번에 보내지 못한 기록을 보냅니다. */
    private fun startEventSender() {
        if (eventSender != null) {
            return
        }
        val credentialStore = DeviceCredentialStore(this)
        val sender = EventSender(
            outbox = EventOutbox(File(noBackupFilesDir, OUTBOX_DIR), KeystoreSealer()),
            transport = DeviceEventApi(BuildConfig.VERSION_NAME),
            credentials = { credentialStore.load() },
            clock = System::currentTimeMillis,
            scheduler = SingleThreadEventScheduler(),
            listener = SenderListener(),
        )
        eventSender = sender
        sender.flush()
    }

    /** 낙상이 확정되면 한 번 불립니다. 프레임 시계(부팅 뒤 밀리초)를 기기 시각으로 바꿔 이벤트를 만듭니다. 좌표는 로그에 남기지 않습니다. */
    private fun onFallConfirmed(fall: FallDetection) {
        Log.i(TAG, "낙상 확정: 점수 ${fall.score}")
        val version = configVersion ?: return
        val now = System.currentTimeMillis()
        val epochOffsetMs = now - SystemClock.uptimeMillis()
        eventSender?.submit(PendingEvent.fallDetected(fall, version, epochOffsetMs, now))
    }

    /** 보내기 실행기 스레드에서 불립니다. 사건 ID·오류 코드 외의 값(토큰, 좌표)은 로그에 남기지 않습니다. */
    private inner class SenderListener : EventSender.Listener {
        override fun onAccepted(event: PendingEvent, result: EventSendResult.Accepted) {
            // 사건 모드 시작(사건 ID로 재확인 좌표·상태 확인)은 #122가 여기에 붙입니다.
            if (result.isIncidentMode) Log.i(TAG, "사건 모드 시작 지시를 받음")
        }

        override fun onRejected(event: PendingEvent, result: EventSendResult.Rejected) {
            Log.w(TAG, "서버가 받지 않은 기록을 지움: ${result.status} ${result.code}")
        }

        override fun onStoreFailed(event: PendingEvent, error: Exception) {
            Log.w(TAG, "보관함에 쓰지 못해 한 번만 보냄: ${error.javaClass.simpleName}")
        }

        override fun onTokenRevoked() {
            Handler(Looper.getMainLooper()).post(::stopForRevokedToken)
        }
    }

    /** 폐기된 토큰: 감지를 멈추고 등록 정보를 지운 뒤 다시 등록 화면을 엽니다. 보관함은 [EventSender]가 이미 비웠습니다(G-54). */
    private fun stopForRevokedToken() {
        Log.w(TAG, "기기 토큰이 폐기됨. 감지를 멈춥니다.")
        DetectionState(this).isDetectionStarted = false
        DeviceCredentialStore(this).clear()
        // 백그라운드에서 화면을 여는 것은 "다른 앱 위에 표시" 권한이 있을 때만 됩니다. 없으면 앱을 열 때 DT-010이 등록 화면으로 보냅니다.
        startActivity(DT020RegisterActivity.registerAgainIntent(this).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        stopSelf()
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
        eventSender?.shutdown()
        eventSender = null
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
        private const val OUTBOX_DIR = "event_outbox"

        /** 화면이 보이는 동안(설치 완료, 감지 화면) 부릅니다. 카메라 포그라운드 서비스는 앱이 보일 때만 시작할 수 있습니다. */
        fun start(context: Context) {
            ContextCompat.startForegroundService(context, Intent(context, DetectionService::class.java))
        }
    }
}
