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
import androidx.camera.core.CameraState
import androidx.camera.core.ImageAnalysis
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.LiveData
import cloud.carenoteai.detect.BuildConfig
import cloud.carenoteai.detect.api.DeviceConfigApi
import cloud.carenoteai.detect.api.DeviceEventApi
import cloud.carenoteai.detect.api.EventSendResult
import cloud.carenoteai.detect.api.HttpShadowModelDownloader
import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.api.ShadowModelApi
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.config.DeviceConfigSync
import cloud.carenoteai.detect.config.DeviceSettings
import cloud.carenoteai.detect.heartbeat.CameraHealth
import cloud.carenoteai.detect.heartbeat.DarknessMeter
import cloud.carenoteai.detect.heartbeat.DeviceVitals
import cloud.carenoteai.detect.heartbeat.FpsMeter
import cloud.carenoteai.detect.heartbeat.HeartbeatResult
import cloud.carenoteai.detect.heartbeat.HeartbeatSender
import cloud.carenoteai.detect.heartbeat.HeartbeatState
import cloud.carenoteai.detect.heartbeat.MotionMarker
import cloud.carenoteai.detect.heartbeat.ThermalThrottle
import cloud.carenoteai.detect.outbox.EventOutbox
import cloud.carenoteai.detect.outbox.EventScheduler
import cloud.carenoteai.detect.outbox.EventSender
import cloud.carenoteai.detect.outbox.KeystoreSealer
import cloud.carenoteai.detect.outbox.SingleThreadEventScheduler
import cloud.carenoteai.detect.pages.DT020RegisterActivity
import cloud.carenoteai.detect.pose.PoseAnalyzer
import cloud.carenoteai.detect.shadow.ShadowModelStore
import cloud.carenoteai.detect.shadow.ShadowModelSync
import cloud.carenoteai.detect.shadow.ShadowModelSyncOutcome
import cloud.carenoteai.detect.storage.DeviceCredentialStore
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * 상시 감지 서비스(F-DEV-07). 포그라운드 서비스(카메라)로 돌고 상태 표시줄에 "돌봄 진행 중"을 고정합니다.
 * - 화면이 꺼져도 CPU가 멈추지 않게 부분 wake lock을 잡습니다. 카메라는 이 서비스의 생명주기에 묶입니다.
 * - 앱 프로세스가 죽으면 시스템이 다시 시작하게 `START_STICKY`를 돌려줍니다. 다시 시작할 때 포그라운드 서비스를 열 수 없으면
 *   (Android 14+의 백그라운드 시작 제한) 눌러서 다시 시작하는 알림을 띄웁니다.
 * - 시작할 때와 `configPollMin`분마다 서버 설정을 받아([DeviceConfigSync], #627) 그 값으로 판정하고, 이벤트에 그 설정의 버전을 싣습니다.
 *   설정을 한 번도 받지 못했으면 카메라를 열지 않고(감지를 시작하지 않음) 받는 대로 시작합니다(02 F-DEV-06 3번).
 * - 프레임마다 자세와 낙상을 판정합니다([ActiveDetection], #111). 판정·전송 뒤 스켈레톤 보기가 켜져 있으면 최신 값 하나를 넘깁니다([FrameProcessor], #661).
 * - 확정한 낙상은 바로 서버로 보내고, 실패하면 암호화 보관함에 두었다가 다시 보냅니다([EventSender], #112).
 *   401 `DEVICE_TOKEN_REVOKED`를 받으면 감지를 멈추고 다시 등록 화면(`DT-020`)을 엽니다(02 F-DEV-05).
 * - 설정의 섀도 모델 해시가 가진 모델과 다르면 설정 받기 스레드에서 모델을 받아 바꿉니다([ShadowModelSync], #651).
 *   낙상 이벤트에는 가진 모델의 버전만 기록용으로 싣고(점수는 #596 전까지 `null`), 판정·경보에는 쓰지 않습니다.
 * - 설정을 받아 감지를 시작하면 `heartbeatIntervalSec`마다 heartbeat를 한 번씩 보냅니다([HeartbeatSender], #118). 보관함에 쌓지 않고 실패하면 버립니다.
 *   응답의 서버 시각으로 기기 시각과의 차이를 남깁니다([DetectionStatus.clockOffsetMs]).
 * - 카메라를 열지 못하면 간격을 늘려 가며 다시 엽니다. `cameraFailMin`분 넘게 열지 못하면 heartbeat에 카메라 실패를 싣습니다([CameraHealth], #118).
 * - heartbeat 주기마다 기기 온도를 보고 `highTempC` 이상이면 추론 fps를 `thermalFpsSteps` 순서로 낮추고, 내려가면 되돌립니다([ThermalThrottle], #118).
 * - 영상은 저장하지 않습니다. 활동 요약(#113), WebSocket(#101)은 뒤 이슈가 이 서비스에 붙입니다.
 */
class DetectionService : LifecycleService() {
    private val cameraExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private var analyzer: PoseAnalyzer? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var eventSender: EventSender? = null
    private var configSync: DeviceConfigSync? = null
    private var cameraProvider: ProcessCameraProvider? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private var isRevoked = false
    private val shadowModelStore by lazy { shadowModelStoreOf(this) }
    private val outbox by lazy { outboxOf(this) }

    // heartbeat(#118). 분석 스레드·heartbeat 스레드·화면 스레드가 함께 쓰는 것은 각 클래스가 잠급니다.
    private val cameraHealth = CameraHealth()
    private val darkness = DarknessMeter()
    private val motion = MotionMarker()
    private val fpsMeter = FpsMeter(SystemClock.uptimeMillis())
    @Volatile
    private var thermal: ThermalThrottle? = null
    private var heartbeatScheduler: EventScheduler? = null
    private var cameraState: LiveData<CameraState>? = null

    /** 감지 서비스가 묶은 분석 용도. 아직 묶지 않았으면 `null`. 화면 스레드에서만 씁니다. */
    private var boundAnalysis: ImageAnalysis? = null
    private val cameraRetry = Runnable { active?.let { startCamera(currentInferenceFps(it.settings)) } }

    /** 지금 판정에 쓰는 설정과 판정기. 화면 스레드에서만 바꾸고, 분석 스레드는 읽기만 합니다. */
    @Volatile
    private var active: ActiveDetection? = null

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
        DetectionStatus.isServiceRunning = true
        startEventSender()
        startConfigSync()
        val stored = DeviceConfigRepository(this).currentOrNull()
        if (stored != null) {
            // 다시 켜도 저장한 마지막 설정으로 바로 감지를 시작합니다. 새 설정은 받는 대로 바꿔 끼웁니다.
            applySettings(stored)
        } else {
            // 설정을 한 번도 받지 못했으면 감지(카메라)를 시작하지 않습니다(F-DEV-06 3번). 받는 대로 시작합니다. 연결 오류 표시는 감지 화면이 합니다.
            Log.w(TAG, "감지 설정이 없어 받은 뒤 감지를 시작합니다.")
        }
        reopenCameraIfClosed()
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

    /**
     * 새 설정을 적용합니다(화면 스레드). 버전이 같으면 그대로 둡니다. 판정은 [ActiveDetection]을 바꿔 끼워 그 다음 프레임부터 새 값을 쓰고,
     * 추론 fps가 바뀌었거나 카메라가 아직 없으면 카메라 분석기를 새로 엽니다. 바꿔 끼우는 순간 진행 중이던 낙상 후보는 버려집니다(PR 본문).
     */
    private fun applySettings(settings: DeviceSettings) {
        if (!DetectionStatus.isServiceRunning) return
        DetectionStatus.isAppUpdateNeeded = settings.isUpdateNeeded(BuildConfig.VERSION_NAME)
        val previous = active
        if (previous?.settings?.configVersion == settings.configVersion) return
        active = ActiveDetection(settings, shadowModelStore::version)
        DetectionStatus.onConfigApplied(settings.configVersion)
        val device = settings.device
        val throttle = thermal
        if (throttle == null) {
            thermal = ThermalThrottle(device.inferenceFps, device.thermalFpsSteps, device.highTempC)
        } else {
            throttle.update(device.inferenceFps, device.thermalFpsSteps, device.highTempC)
        }
        if (analyzer == null || previous?.settings?.device?.inferenceFps != device.inferenceFps) {
            startCamera(currentInferenceFps(settings))
        } else {
            analyzer?.setInferenceFps(currentInferenceFps(settings))
        }
        startHeartbeat()
    }

    /** 발열 단계를 넣은 지금의 추론 fps */
    private fun currentInferenceFps(settings: DeviceSettings): Int = thermal?.fps ?: settings.device.inferenceFps

    private fun startCamera(inferenceFps: Int) {
        mainHandler.removeCallbacks(cameraRetry)
        closeAnalyzer()
        cameraHealth.onAttempt(SystemClock.uptimeMillis())
        val processor = FrameProcessor({ active }, DetectionStatus.skeletonPreview, motion, ::onFallConfirmed)
        val poseAnalyzer = PoseAnalyzer(
            this,
            inferenceFps,
            onLuma = { luma, uptimeMs -> active?.let { darkness.onLuma(luma, uptimeMs, it.settings.device.darkLumaThreshold) } },
        ) { frame ->
            fpsMeter.onFrame()
            DetectionStatus.onPose(frame)
            processor.onFrame(frame, System.currentTimeMillis(), SystemClock.uptimeMillis())
        }
        analyzer = poseAnalyzer
        val providerFuture = ProcessCameraProvider.getInstance(this)
        providerFuture.addListener({
            if (analyzer !== poseAnalyzer) return@addListener
            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888)
                .build()
                .also { it.setAnalyzer(cameraExecutor, poseAnalyzer) }
            try {
                val provider = providerFuture.get()
                provider.unbindAll()
                val camera = provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, analysis)
                cameraProvider = provider
                boundAnalysis = analysis
                watchCameraState(camera.cameraInfo.cameraState)
            } catch (e: Exception) {
                // 카메라 열기 실패는 간격을 늘려 다시 열고, 오래 이어지면 heartbeat의 isCameraOk(#118)로 서버에 알립니다.
                Log.w(TAG, "카메라를 열지 못함: ${e.javaClass.simpleName}")
                scheduleCameraRetry()
            }
        }, ContextCompat.getMainExecutor(this))
    }

    /**
     * 카메라가 열렸는지 봅니다(화면 스레드). 열리면 실패 기록을 지우고, 열려 있지 않으면 그때부터 셉니다(다른 앱이 카메라를 가져간 때 등).
     * 오류로 닫히면 간격을 늘려 다시 엽니다. 다시 열 수 있는 오류는 CameraX가 스스로 다시 열므로 기다립니다.
     */
    private fun watchCameraState(state: LiveData<CameraState>) {
        cameraState?.removeObservers(this)
        cameraState = state
        state.observe(this) { current ->
            val now = SystemClock.uptimeMillis()
            when {
                current.type == CameraState.Type.OPEN -> cameraHealth.onOpened()
                current.type == CameraState.Type.CLOSED && current.error != null -> {
                    Log.w(TAG, "카메라가 오류로 닫힘: ${current.error?.code}")
                    scheduleCameraRetry()
                }
                else -> cameraHealth.onAttempt(now)
            }
        }
    }

    /**
     * 카메라 공급자(`ProcessCameraProvider`)는 프로세스에 하나라, 설치 다시 확인(`DT-030`)의 `unbindAll`이 감지 분석까지 뗍니다.
     * 그때 감지 카메라는 오류 없이 닫히므로 늘린 간격 재시도로 다시 열지 않습니다(다시 열면 `DT-030` 미리 보기를 떼어 냄).
     * 대신 서비스를 다시 부를 때(`DT-030` 완료, `DT-050`·`DT-040`이 다시 보일 때) 감지 분석이 떼어져 있으면 엽니다.
     * 카메라 상태 값은 늦게 오므로 공급자에 지금 묶여 있는지(`isBound`)로 봅니다. 처음 켤 때처럼 아직 묶지 않았으면 그대로 둡니다.
     */
    private fun reopenCameraIfClosed() {
        val current = active ?: return
        val provider = cameraProvider ?: return
        val analysis = boundAnalysis ?: return
        if (analyzer != null && !provider.isBound(analysis)) {
            Log.i(TAG, "닫힌 감지 카메라를 다시 엽니다.")
            startCamera(currentInferenceFps(current.settings))
        }
    }

    /** 실패가 이어질수록 늘린 간격 뒤에 카메라를 다시 엽니다. 이미 잡힌 재시도는 하나로 바꿉니다. */
    private fun scheduleCameraRetry() {
        if (!DetectionStatus.isServiceRunning) return
        val delayMs = cameraHealth.onFailed(SystemClock.uptimeMillis())
        mainHandler.removeCallbacks(cameraRetry)
        mainHandler.postDelayed(cameraRetry, delayMs)
    }

    /** 카메라 분석을 떼고, 남은 분석이 끝난 뒤 모델을 닫습니다. */
    private fun closeAnalyzer() {
        cameraState?.removeObservers(this)
        cameraState = null
        boundAnalysis = null
        val current = analyzer ?: return
        analyzer = null
        cameraProvider?.unbindAll()
        if (!cameraExecutor.isShutdown) cameraExecutor.execute { current.close() }
    }

    /** 서비스가 켜질 때 한 번 만들고, 바로 한 번 받은 뒤 `configPollMin`분마다 다시 받습니다. */
    private fun startConfigSync() {
        if (configSync != null) {
            return
        }
        val credentialStore = DeviceCredentialStore(this)
        val sync = DeviceConfigSync(
            repository = DeviceConfigRepository(this),
            transport = DeviceConfigApi(BuildConfig.VERSION_NAME),
            credentials = { credentialStore.load() },
            scheduler = SingleThreadEventScheduler(),
            listener = ConfigListener(),
            shadowModel = ShadowModelSync(shadowModelStore, ShadowModelApi(BuildConfig.VERSION_NAME), HttpShadowModelDownloader()),
        )
        configSync = sync
        sync.start()
    }

    /** 감지를 시작하면 한 번 만들고, 바로 한 번 보낸 뒤 `heartbeatIntervalSec`초마다 보냅니다. 주기는 보낼 때마다 지금 설정에서 읽습니다. */
    private fun startHeartbeat() {
        if (heartbeatScheduler != null) return
        val credentialStore = DeviceCredentialStore(this)
        val sender = HeartbeatSender(DeviceEventApi(BuildConfig.VERSION_NAME), { credentialStore.load() }, System::currentTimeMillis)
        val scheduler = SingleThreadEventScheduler()
        heartbeatScheduler = scheduler
        var intervalSec: Int? = active?.settings?.device?.heartbeatIntervalSec
        fun tick() {
            val settings = active?.settings
            if (settings != null) {
                intervalSec = settings.device.heartbeatIntervalSec
                sendHeartbeat(sender, settings)
            }
            // 설정이 없으면(감지를 멈춘 사이) 보내지 않고, 마지막 주기 뒤에 다시 봅니다.
            val next = intervalSec ?: return
            scheduler.schedule(TimeUnit.SECONDS.toMillis(next.toLong())) { tick() }
        }
        scheduler.execute { tick() }
    }

    /** heartbeat 스레드에서 한 번 보냅니다. 발열 단계를 먼저 바꾸고, 그 결과와 기기 상태를 싣습니다. 토큰·본문은 로그에 남기지 않습니다. */
    private fun sendHeartbeat(sender: HeartbeatSender, settings: DeviceSettings) {
        val now = SystemClock.uptimeMillis()
        val device = settings.device
        val vitals = DeviceVitals.read(this)
        val throttle = thermal
        val fps = throttle?.let { before ->
            val previousFps = before.fps
            before.evaluate(vitals.temperatureC).also { next ->
                if (next != previousFps) {
                    Log.i(TAG, "발열 단계 추론 fps: $previousFps → $next")
                    mainHandler.post { analyzer?.setInferenceFps(next) }
                }
            }
        } ?: device.inferenceFps
        val state = HeartbeatState(
            batteryPct = vitals.batteryPct,
            isCharging = vitals.isCharging,
            temperatureC = vitals.temperatureC,
            appVersion = BuildConfig.VERSION_NAME,
            actualFps = fpsMeter.take(now),
            isCameraOk = cameraHealth.isCameraOk(now, device.cameraFailMin),
            isWsConnected = DetectionStatus.isWsConnected,
            lastMotionEpochMs = motion.lastMotionEpochMs,
            isTooDark = darkness.isTooDark(now, device.darkConfirmSec),
            pendingEventCount = outbox.count(),
        )
        val result = sender.send(state, settings.configVersion)
        if (result is HeartbeatResult.Sent) {
            result.clockOffsetMs?.let { DetectionStatus.clockOffsetMs = it }
        }
        DetectionStatus.lastHeartbeat = HeartbeatReport(System.currentTimeMillis(), state, result is HeartbeatResult.Sent, fps)
        if (result == HeartbeatResult.TokenRevoked) {
            // 이벤트 전송·설정 받기와 같은 폐기 처리: 보관함을 비운 뒤 SenderListener.onTokenRevoked가 감지를 멈춥니다.
            val events = this.eventSender
            if (events != null) events.revokeToken() else mainHandler.post(::stopForRevokedToken)
        }
    }

    /** 서비스가 켜질 때 한 번 만들고, 지난번에 보내지 못한 기록을 보냅니다. */
    private fun startEventSender() {
        if (eventSender != null) {
            return
        }
        val credentialStore = DeviceCredentialStore(this)
        val sender = EventSender(
            outbox = outbox,
            transport = DeviceEventApi(BuildConfig.VERSION_NAME),
            credentials = { credentialStore.load() },
            clock = System::currentTimeMillis,
            scheduler = SingleThreadEventScheduler(),
            listener = SenderListener(),
        )
        eventSender = sender
        sender.flush()
    }

    /** 낙상이 확정되면 한 번 불립니다. 이벤트에는 판정에 쓴 설정의 `configVersion`이 실려 있습니다([ActiveDetection]). 좌표는 로그에 남기지 않습니다. */
    private fun onFallConfirmed(event: PendingEvent) {
        Log.i(TAG, "낙상 확정")
        eventSender?.submit(event)
    }

    /** 설정 받기 실행기 스레드에서 불립니다. 응답 본문·위치 라벨은 로그에 남기지 않습니다. */
    private inner class ConfigListener : DeviceConfigSync.Listener {
        override fun onSettings(settings: DeviceSettings) {
            mainHandler.post { applySettings(settings) }
        }

        override fun onTokenRevoked() {
            // 이벤트 전송(#623)과 같은 폐기 처리: 보관함을 비운 뒤 SenderListener.onTokenRevoked가 감지를 멈춥니다.
            val sender = eventSender
            if (sender != null) sender.revokeToken() else mainHandler.post(::stopForRevokedToken)
        }

        /** 결과 이름만 남깁니다. presigned URL·버킷 이름·모델 경로는 로그에 남기지 않습니다. */
        override fun onShadowModel(outcome: ShadowModelSyncOutcome) {
            if (outcome != ShadowModelSyncOutcome.UP_TO_DATE) Log.i(TAG, "섀도 모델 맞추기: ${outcome.name}")
        }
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
            mainHandler.post(::stopForRevokedToken)
        }
    }

    /** 폐기된 토큰: 감지를 멈추고 등록 정보와 받아 둔 설정을 지운 뒤 다시 등록 화면을 엽니다. 보관함은 [EventSender]가 이미 비웠습니다(G-54). */
    private fun stopForRevokedToken() {
        if (isRevoked) return
        isRevoked = true
        Log.w(TAG, "기기 토큰이 폐기됨. 감지를 멈춥니다.")
        DetectionState(this).isDetectionStarted = false
        DeviceCredentialStore(this).clear()
        DeviceConfigRepository(this).clear()
        shadowModelStore.revoke()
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
        DetectionStatus.onServiceStopped()
        super.onDestroy()
        eventSender?.shutdown()
        eventSender = null
        configSync?.shutdown()
        configSync = null
        heartbeatScheduler?.shutdown()
        heartbeatScheduler = null
        active = null
        mainHandler.removeCallbacksAndMessages(null)
        closeAnalyzer()
        cameraExecutor.shutdown()
        wakeLock?.takeIf { it.isHeld }?.release()
        wakeLock = null
    }

    companion object {
        private const val TAG = "DetectionService"
        private const val WAKE_LOCK_TAG = "carenote:detection"
        private const val OUTBOX_DIR = "event_outbox"
        private const val SHADOW_MODEL_DIR = "shadow-model"

        private fun shadowModelStoreOf(context: Context) = ShadowModelStore(File(context.noBackupFilesDir, SHADOW_MODEL_DIR))

        private fun outboxOf(context: Context) = EventOutbox(File(context.noBackupFilesDir, OUTBOX_DIR), KeystoreSealer())

        /** 감지 서비스 밖(설치 확인 `DT-030`)에서 401 `DEVICE_TOKEN_REVOKED`를 받았을 때 보관함을 비웁니다(G-54). */
        fun clearOutbox(context: Context) = outboxOf(context).clear()

        /** 화면이 보이는 동안(설치 완료, 감지 화면) 부릅니다. 카메라 포그라운드 서비스는 앱이 보일 때만 시작할 수 있습니다. */
        fun start(context: Context) {
            ContextCompat.startForegroundService(context, Intent(context, DetectionService::class.java))
        }
    }
}
