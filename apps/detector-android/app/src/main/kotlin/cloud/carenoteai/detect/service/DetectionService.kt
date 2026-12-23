package cloud.carenoteai.detect.service

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.content.pm.ServiceInfo
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.camera.core.CameraState
import androidx.camera.core.ImageAnalysis
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.LiveData
import cloud.carenoteai.detect.BuildConfig
import cloud.carenoteai.detect.DetectorApplication
import cloud.carenoteai.detect.activity.ActivityRecorder
import cloud.carenoteai.detect.activity.ActivityStore
import cloud.carenoteai.detect.api.DeviceConfigApi
import cloud.carenoteai.detect.api.DeviceEventApi
import cloud.carenoteai.detect.api.DeviceStateApi
import cloud.carenoteai.detect.api.EventSendResult
import cloud.carenoteai.detect.api.HttpShadowModelDownloader
import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.api.ShadowModelApi
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.config.DeviceConfigSync
import cloud.carenoteai.detect.config.DeviceSettings
import cloud.carenoteai.detect.config.LiveVideoQuality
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
import cloud.carenoteai.detect.outbox.OutboxPolicy
import cloud.carenoteai.detect.outbox.SingleThreadEventScheduler
import cloud.carenoteai.detect.judge.PoseJoint
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.pages.DT020RegisterActivity
import cloud.carenoteai.detect.pose.FrameThrottle
import cloud.carenoteai.detect.pose.PoseAnalyzer
import cloud.carenoteai.detect.pose.PoseFrame
import cloud.carenoteai.detect.push.DeviceCommand
import cloud.carenoteai.detect.push.FcmTokenReporter
import cloud.carenoteai.detect.live.LiveKitPublisher
import cloud.carenoteai.detect.realtime.IncidentMode
import cloud.carenoteai.detect.realtime.LiveStream
import cloud.carenoteai.detect.realtime.RealtimeClient
import cloud.carenoteai.detect.realtime.StatePollTiming
import cloud.carenoteai.detect.realtime.StatePoller
import cloud.carenoteai.detect.realtime.WsMessages
import cloud.carenoteai.detect.judge.secToMs
import cloud.carenoteai.detect.shadow.ScoredWindow
import cloud.carenoteai.detect.shadow.ShadowModelStore
import cloud.carenoteai.detect.shadow.ShadowRecordGate
import cloud.carenoteai.detect.shadow.ShadowScorer
import cloud.carenoteai.detect.shadow.ShadowModelSync
import cloud.carenoteai.detect.shadow.ShadowModelSyncOutcome
import cloud.carenoteai.detect.storage.DeviceCredentialStore
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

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
 * - 사건 모드(#122, 03 F-DET-07): WebSocket(`/api/v1/realtime`)을 늘 열어 두고([RealtimeClient]), 상태 조회를 평소 `statePollSec`초·사건 모드 `statePollIncidentSec`초마다 부릅니다([StatePoller]).
 *   자기 기기는 낙상 이벤트 응답의 사건 ID로, 다른 기기는 `INCIDENT_MODE_START`·상태 조회로 사건 모드를 시작합니다([IncidentMode]).
 *   사건 모드인 동안 판정이 끝난 프레임을 초당 `skeletonStreamFps`번 `SKELETON_FRAME`으로 보냅니다. 감지는 그대로 계속합니다.
 *   FCM `CHECK_STATE`를 받으면 WebSocket을 다시 잇고 상태를 바로 조회합니다([DeviceCommand]).
 * - 판정한 프레임을 1분 칸에 모아 시각이 끝나면 `ACTIVITY_BATCH`를 보내고, 실패하면 24시간까지 보관합니다([ActivityRecorder], #113).
 * - 영상은 저장하지 않습니다. 영상 송출(#175)은 뒤 이슈가 이 서비스에 붙입니다.
 * - 시연용 영상 입력(#162): 카메라 분석기에 [DemoInput]의 입력구를 붙입니다. 영상 프레임은 카메라 프레임과 같은 분석 스레드·분석기·판정을 탑니다.
 *   받은 설정마다 "데모 모드 허용"을 [DemoInput]에 알리고, 꺼지면 데모를 멈춥니다.
 */
class DetectionService : LifecycleService() {
    private val cameraExecutor: ExecutorService = Executors.newSingleThreadExecutor()

    /** 시연용 영상 프레임이 분석 줄에 들어가 있는지. 하나씩만 넣어 프레임이 줄에 쌓이지 않게 합니다(#162). */
    private val isDemoFrameQueued = AtomicBoolean(false)
    private var analyzer: PoseAnalyzer? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var eventSender: EventSender? = null
    private var configSync: DeviceConfigSync? = null
    private var cameraProvider: ProcessCameraProvider? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private var isRevoked = false
    private val shadowModelStore by lazy { shadowModelStoreOf(this) }

    // 섀도 낙상 모델(03 F-DET-02, #596). 기록용이고 판정·경보에 쓰지 않습니다. 추론은 이 스레드에서만 해 판정 스레드를 막지 않습니다.
    private val shadowExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val shadowRecordGate = ShadowRecordGate(
        rules = { active?.settings?.shadowRecord },
        lookbackMs = { active?.settings?.rules?.let { secToMs(it.clipBeforeSec + it.clipAfterSec) } ?: 0L },
    )
    private val shadowScorer by lazy {
        ShadowScorer(
            shadowModelStore,
            shadowExecutor,
            historyMs = { active?.settings?.rules?.let { secToMs((it.clipBeforeSec + it.clipAfterSec + it.stillConfirmSec + it.recoveryHoldSec) * SHADOW_HISTORY_MARGIN) } ?: 0L },
            onWindow = ::onShadowWindow,
            onCandidate = shadowRecordGate::onRuleCandidate,
            onError = { e -> Log.w(TAG, "섀도 추론 실패: ${e.javaClass.simpleName}") },
        )
    }
    private val outbox by lazy { outboxOf(this) }

    // 활동 요약(#113). 낙상 기록과 보관함·전송 줄이 달라 서로 막거나 밀어내지 않습니다.
    private var activitySender: EventSender? = null
    @Volatile
    private var activity: ActivityRecorder? = null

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

    // 사건 모드(#122). 상태 바꾸기는 IncidentMode가 잠그고, 연결·조회는 각자의 실행기 스레드에서 돕니다.
    private val incidentMode = IncidentMode { incidentId ->
        // 사건 ID만 남깁니다(좌표·토큰은 남기지 않음).
        Log.i(TAG, if (incidentId != null) "사건 모드 시작: $incidentId" else "사건 모드 멈춤")
        DetectionStatus.onIncidentChanged(incidentId)
        // 사건이 끝나면 누움 구간을 새로 셉니다(닫은 뒤에도 누워 있으면 다시 알림, 03 F-DET-04 4번).
        if (incidentId == null) active?.restartLying()
        // 사건 모드가 꺼지면 영상도 멈춥니다(#185). 보통은 `STREAM_STOP`이나 상태 조회가 먼저 멈춥니다.
        if (incidentId == null) liveStream?.stopAll()
    }
    @Volatile
    private var realtime: RealtimeClient? = null
    @Volatile
    private var statePoller: StatePoller? = null

    // 실시간 영상 송출(#185). 상태 조회·WebSocket이 지시를 넘기고, 카메라 분석 스레드가 프레임을 넣습니다.
    @Volatile
    private var livePublisher: LiveKitPublisher? = null
    @Volatile
    private var liveStream: LiveStream? = null

    /** 좌표를 보낼 기기 ID. 프레임마다 Keystore를 열지 않게 서비스가 켜질 때 한 번 읽습니다. */
    @Volatile
    private var streamDeviceId: String? = null

    /** 사건 모드 좌표를 `skeletonStreamFps`로만 보냅니다. 분석 스레드에서만 씁니다. */
    private var streamThrottle: FrameThrottle? = null

    /** 지금 판정에 쓰는 설정과 판정기. 화면 스레드에서만 바꾸고, 분석 스레드는 읽기만 합니다. */
    @Volatile
    private var active: ActiveDetection? = null

    /** 카메라 분석기에 마지막으로 반영한 설정의 추론 fps(발열 단계를 넣기 전). 화면 스레드에서만 씁니다. */
    private var cameraInferenceFps: Int? = null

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
        startRealtime()
        startActivityRecorder()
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
     * 새 설정을 적용합니다(화면 스레드). 버전이 같으면 그대로 둡니다. 낙상 후보가 있으면 [ActiveDetection]이 미뤄 두었다가
     * 후보가 끝난 다음 프레임에 바꾸고, 그때 [onSettingsChanged]를 부릅니다(이슈 #632). 카메라 fps, heartbeat 주기도 그때 함께 바뀝니다.
     */
    private fun applySettings(settings: DeviceSettings) {
        if (!DetectionStatus.isServiceRunning) return
        DetectionStatus.isAppUpdateNeeded = settings.isUpdateNeeded(BuildConfig.VERSION_NAME)
        // "데모 모드 허용"은 감지 값이 아니라 설정 버전이 바뀌지 않으므로, 같은 버전이어도 받을 때마다 반영합니다(#162).
        DemoInput.onAllowedChanged(settings.isDemoModeAllowed)
        // 대상자 운영 상태도 설정 버전과 상관없이 바뀝니다(#958). 판정에는 쓰지 않고 `DT-040` 표시만 바꿉니다.
        DetectionStatus.onRecipientStatus(settings.isRecipientActive)
        val current = active
        if (current == null) {
            active = ActiveDetection(settings, incidentMode::isRecoveryPending, shadowScorer)
            onSettingsChanged()
            // 처음 설정을 받으면 상태 조회 주기를 알게 되므로 바로 한 번 부르고 주기를 시작합니다.
            statePoller?.pollNow()
        } else if (current.also { it.updateDevice(settings) }.offer(settings)) {
            onSettingsChanged()
        }
    }

    /** 판정 설정이 바뀐 뒤 카메라, 발열 단계, heartbeat를 맞춥니다(화면 스레드). */
    private fun onSettingsChanged() {
        if (!DetectionStatus.isServiceRunning) return
        val settings = active?.settings ?: return
        DetectionStatus.onConfigApplied(settings.configVersion, settings.rules.requireLying)
        val device = settings.device
        val throttle = thermal
        if (throttle == null) {
            thermal = ThermalThrottle(device.inferenceFps, device.thermalFpsSteps, device.highTempC)
        } else {
            throttle.update(device.inferenceFps, device.thermalFpsSteps, device.highTempC)
        }
        if (analyzer == null || cameraInferenceFps != device.inferenceFps) {
            startCamera(currentInferenceFps(settings))
        } else {
            analyzer?.setInferenceFps(currentInferenceFps(settings))
            DemoInput.inferenceFps = currentInferenceFps(settings)
        }
        cameraInferenceFps = device.inferenceFps
        startHeartbeat()
    }

    /** 발열 단계를 넣은 지금의 추론 fps */
    private fun currentInferenceFps(settings: DeviceSettings): Int = thermal?.fps ?: settings.device.inferenceFps

    private fun startCamera(inferenceFps: Int) {
        mainHandler.removeCallbacks(cameraRetry)
        closeAnalyzer()
        cameraHealth.onAttempt(SystemClock.uptimeMillis())
        val processor = FrameProcessor({ active }, DetectionStatus.skeletonPreview, motion, onJudged = ::onJudged, activity = activity, onSettingsApplied = { mainHandler.post(::onSettingsChanged) }, onLying = ::onLyingConfirmed, onFall = ::onFallConfirmed)
        val poseAnalyzer = try {
            createAnalyzer(inferenceFps, processor)
        } catch (e: RuntimeException) {
            // 자세 모델을 만들지 못해도 앱을 끄지 않고 간격을 늘려 다시 시도합니다.
            onAnalysisError("자세 모델 만들기", e)
            scheduleCameraRetry()
            return
        }
        analyzer = poseAnalyzer
        DemoInput.inferenceFps = inferenceFps
        DemoInput.frameSink = { bitmap -> queueDemoFrame(poseAnalyzer, bitmap) }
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
                val camera = provider.bindToLifecycle(this, DETECTION_CAMERA, analysis)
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

    /** 분석 오류를 폰에 남깁니다. 로그에는 종류만 씁니다. */
    private fun onAnalysisError(place: String, e: Exception) {
        Log.w(TAG, "$place 실패: ${e.javaClass.simpleName}")
        DetectorApplication.errorLog(this).add(e, place, isFatal = false)
    }

    /** 추론이 멈춘 분석기를 버리고 간격을 두어 새로 만듭니다(화면 스레드). 그 사이 이미 바뀌었으면 그대로 둡니다. */
    private fun restartAnalyzer(failed: PoseAnalyzer?) {
        if (failed == null || analyzer !== failed) return
        closeAnalyzer()
        scheduleCameraRetry()
    }

    private fun createAnalyzer(inferenceFps: Int, processor: FrameProcessor): PoseAnalyzer {
        // 추론 오류를 알린 분석기가 아직 쓰는 분석기인지 견주려고 담아 둡니다.
        var created: PoseAnalyzer? = null
        return PoseAnalyzer(
            this,
            inferenceFps,
            isCameraPaused = { DemoInput.isActive },
            onLuma = { luma, uptimeMs -> active?.let { darkness.onLuma(luma, uptimeMs, it.settings.device.darkLumaThreshold) } },
            onCameraFrame = { image -> livePublisher?.push(image) },
            onFailed = { e ->
                onAnalysisError("자세 추론", e)
                mainHandler.post { restartAnalyzer(created) }
            },
            onResultError = { e -> onAnalysisError("낙상 판정", e) },
        ) { frame ->
            DetectionStatus.onPose(frame)
            processor.onFrame(frame, System.currentTimeMillis(), SystemClock.uptimeMillis())
            // 판정까지 끝난 프레임만 셉니다. 판정 오류가 이어지면 fps가 0으로 내려가 heartbeat와 기기 상태에 드러납니다.
            fpsMeter.onFrame()
            // 판정이 끝난 뒤 좌표만 넘깁니다. 추론은 섀도 스레드에서 합니다(#596).
            active?.let { shadowScorer.offer(frame, currentInferenceFps(it.settings)) }
        }
            .also { created = it }
    }

    /**
     * 시연용 영상 프레임 하나를 카메라 분석 스레드에 넣습니다(#162). 앞 프레임이 아직 줄에 있으면 버리고 거짓입니다.
     * 분석기가 바뀌었으면(카메라 다시 열기) 버립니다. 넣는 쪽은 영상 읽기 스레드입니다.
     */
    private fun queueDemoFrame(target: PoseAnalyzer, bitmap: Bitmap): Boolean {
        if (cameraExecutor.isShutdown || !isDemoFrameQueued.compareAndSet(false, true)) return false
        cameraExecutor.execute {
            try {
                if (analyzer === target && DemoInput.isActive) target.analyzeBitmap(bitmap)
            } finally {
                isDemoFrameQueued.set(false)
            }
        }
        return true
    }

    /** 판정이 끝난 프레임마다 분석 스레드에서 불립니다. 데모 화면의 판정 상태를 남기고 사건 모드 좌표를 보냅니다. */
    private fun onJudged(frame: PoseFrame, posture: Posture?) {
        DemoInput.onJudged(posture)
        streamFrame(frame, posture)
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
        DemoInput.frameSink = null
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
        // 서버가 아직 받지 않은 FCM 토큰은 heartbeat에 실어 알립니다(이슈 #1004). 켤 때 한 번 다시 받아 둡니다.
        val fcmTokens = FcmTokenReporter.of(this)
        FcmTokenReporter.refresh(this, fcmTokens)
        val sender = HeartbeatSender(DeviceEventApi(BuildConfig.VERSION_NAME), { credentialStore.load() }, System::currentTimeMillis, fcmTokens)
        val scheduler = SingleThreadEventScheduler()
        heartbeatScheduler = scheduler
        var intervalSec: Int? = active?.settings?.device?.heartbeatIntervalSec
        fun tick() {
            val settings = active?.settings
            if (settings != null) {
                intervalSec = settings.device.heartbeatIntervalSec
                sendHeartbeat(sender, settings)
                // 카메라 프레임이 끊겨도 끝난 시각의 활동 요약은 보냅니다.
                activity?.tick(System.currentTimeMillis())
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
                    mainHandler.post {
                        analyzer?.setInferenceFps(next)
                        if (analyzer != null) DemoInput.inferenceFps = next
                    }
                }
            }
        } ?: device.inferenceFps
        // 자세 분석이 먼저: 마지막 발열 단계까지 내려가면 영상 송출만 멈추고, 풀린 상태가 이어지면 다시 보냅니다(03 F-DET-07, #1017).
        liveStream?.let { stream ->
            val wasPaused = stream.isPausedForSlow
            stream.onSlow(throttle?.isAtLowestStep == true, now, device.streamResumeHoldSec)
            if (stream.isPausedForSlow != wasPaused) Log.i(TAG, if (stream.isPausedForSlow) "느려져 영상 송출 멈춤" else "영상 송출 다시 시작")
        }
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

    /**
     * 서비스가 켜질 때 한 번 만듭니다. WebSocket을 열고 상태 조회를 시작합니다(설정을 받기 전에는 주기를 몰라 조회하지 않음).
     * FCM `CHECK_STATE`는 [DeviceCommand]를 거쳐 여기로 옵니다.
     */
    private fun startRealtime() {
        if (realtime != null) return
        val credentialStore = DeviceCredentialStore(this)
        streamDeviceId = credentialStore.load()?.deviceId
        val publisher = LiveKitPublisher(
            applicationContext,
            quality = { LiveVideoQuality.of(active?.settings?.device) },
        ) { isStreaming -> DetectionStatus.isVideoStreaming = isStreaming }
        val stream = LiveStream(publisher)
        livePublisher = publisher
        liveStream = stream
        val poller = StatePoller(
            transport = DeviceStateApi(BuildConfig.VERSION_NAME),
            credentials = { credentialStore.load() },
            timing = {
                active?.settings?.device?.let { StatePollTiming(it.statePollSec, it.statePollIncidentSec, it.incidentUnreachableStopMin) }
            },
            incidentMode = incidentMode,
            clock = System::currentTimeMillis,
            scheduler = SingleThreadEventScheduler(),
            onTokenRevoked = ::onRealtimeTokenRevoked,
            stream = stream,
        )
        val client = RealtimeClient(
            credentials = { credentialStore.load() },
            incidentMode = incidentMode,
            clock = System::currentTimeMillis,
            scheduler = SingleThreadEventScheduler(),
            random = Math::random,
            listener = RealtimeListener(),
            stream = stream,
        )
        statePoller = poller
        realtime = client
        DeviceCommand.checkStateHandler = {
            client.reconnectNow()
            poller.pollNow()
        }
        client.start()
        poller.start()
    }

    /** 상태 조회가 401 `DEVICE_TOKEN_REVOKED`를 받음. heartbeat와 같은 폐기 처리를 탑니다. */
    private fun onRealtimeTokenRevoked() {
        val events = eventSender
        if (events != null) events.revokeToken() else mainHandler.post(::stopForRevokedToken)
    }

    /**
     * 분석 스레드에서 판정이 끝난 프레임마다 불립니다(자세 분석이 먼저, 할 일 6번). 사건 모드이고 WebSocket이 인증됐을 때만 `skeletonStreamFps`로 보냅니다.
     * 보낼 줄이 밀리면 [RealtimeClient.send]가 버립니다. 좌표는 로그에 남기지 않습니다.
     */
    private fun streamFrame(frame: PoseFrame, posture: Posture?) {
        if (!incidentMode.isActive) return
        // 자세 요약(F-ESC-11)은 WebSocket이 끊겨 있어도 상태 조회로 보냅니다. 그래서 연결 여부·보내기 간격과 상관없이 먼저 기록합니다(#177 검토).
        incidentMode.recordPosture(posture ?: Posture.UNKNOWN, System.currentTimeMillis())
        val client = realtime ?: return
        val settings = active?.settings ?: return
        val deviceId = streamDeviceId ?: return
        if (!client.isConnected) return
        val fps = settings.device.skeletonStreamFps
        val throttle = streamThrottle ?: FrameThrottle(fps).also { streamThrottle = it }
        throttle.setFps(fps)
        if (!throttle.shouldProcess(SystemClock.uptimeMillis())) return
        val outgoing = incidentMode.nextFrame(deviceId, posture ?: Posture.UNKNOWN, frame.landmarks, PoseJoint.values().size) ?: return
        client.send(WsMessages.skeletonFrame(outgoing, System.currentTimeMillis()))
    }

    /** WebSocket 연결 실행기 스레드에서 불립니다. 오류 코드 이름만 남깁니다. */
    private inner class RealtimeListener : RealtimeClient.Listener {
        override fun onConnectionChanged(isConnected: Boolean) {
            DetectionStatus.isWsConnected = isConnected
        }

        override fun onAuthenticated() {
            // 끊긴 동안 놓친 지시를 받아 옵니다. 서버도 AUTH 뒤에 지금 상태를 다시 보냅니다(06장 5).
            statePoller?.pollNow()
        }

        override fun onAuthFailed(reason: String?) {
            Log.w(TAG, "WebSocket 인증 실패: $reason")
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

    /** 서비스가 켜질 때 한 번 만들고, 지난번에 보내지 못한 활동 요약을 보낸 뒤 모으던 묶음을 이어 갑니다(03 F-DET-06). */
    private fun startActivityRecorder() {
        if (activity != null) return
        val deviceId = streamDeviceId ?: return
        val credentialStore = DeviceCredentialStore(this)
        val sender = EventSender(
            outbox = activityOutboxOf(this),
            transport = DeviceEventApi(BuildConfig.VERSION_NAME),
            credentials = { credentialStore.load() },
            clock = System::currentTimeMillis,
            scheduler = SingleThreadEventScheduler(),
            listener = ActivityListener(),
        )
        val recorder = ActivityRecorder(
            store = activityStoreOf(this),
            scheduler = SingleThreadEventScheduler(),
            deviceId = deviceId,
            configVersion = { active?.settings?.configVersion },
            submit = sender::submit,
            toServerMs = DetectionStatus::serverEpochMs,
            onStoreFailed = { error -> Log.w(TAG, "활동 요약을 저장하지 못함: ${error.javaClass.simpleName}") },
        )
        activitySender = sender
        activity = recorder
        sender.flush()
        recorder.start()
    }

    /** 활동 요약 보내기 실행기 스레드에서 불립니다. 본문은 로그에 남기지 않습니다. */
    private inner class ActivityListener : EventSender.Listener {
        override fun onAccepted(event: PendingEvent, result: EventSendResult.Accepted) = Unit

        override fun onRejected(event: PendingEvent, result: EventSendResult.Rejected) {
            Log.w(TAG, "서버가 받지 않은 활동 요약을 지움: ${result.status} ${result.code}")
        }

        override fun onStoreFailed(event: PendingEvent, error: Exception) {
            Log.w(TAG, "활동 요약을 보관하지 못해 한 번만 보냄: ${error.javaClass.simpleName}")
        }

        override fun onTokenRevoked() {
            // 낙상 기록 보관함도 비우는 같은 폐기 처리를 탑니다(G-54).
            val events = eventSender
            if (events != null) events.revokeToken() else mainHandler.post(::stopForRevokedToken)
        }
    }

    /** 낙상이 확정되면 한 번 불립니다. 이벤트에는 판정에 쓴 설정의 `configVersion`이 실려 있습니다([ActiveDetection]). 좌표는 로그에 남기지 않습니다. */
    private fun onFallConfirmed(event: PendingEvent) {
        Log.i(TAG, "낙상 확정")
        val score = fallScoreOf(event)
        if (DemoInput.isActive) DemoInput.onFall(score)
        eventSender?.submit(event)
        DetectionStatus.onFallDetected(SystemClock.uptimeMillis(), score)
    }

    /**
     * 섀도 스레드에서 창 점수가 나올 때마다 불립니다(#596). 규칙 후보가 없고 기준을 넘으면 기록 전용 메시지를 한 번 보냅니다(03 F-DET-02, `[제안]`).
     * 보관함에 쌓지 않고 실패해도 다시 보내지 않습니다([EventSender]). 점수·좌표는 로그에 남기지 않습니다.
     */
    private fun onShadowWindow(window: ScoredWindow) {
        val settings = active?.settings ?: return
        val nowEpochMs = System.currentTimeMillis()
        val epochOffsetMs = nowEpochMs - SystemClock.uptimeMillis()
        if (!shadowRecordGate.decide(window, epochOffsetMs)) return
        eventSender?.submit(PendingEvent.shadowFallRecord(window.endMs + epochOffsetMs, window.version, window.score, settings.configVersion, nowEpochMs))
    }

    /** 장시간 누움 기준을 채우면 한 번 불립니다(03 F-DET-04). 낙상과 같은 보관함·재전송으로 보냅니다. 좌표는 로그에 남기지 않습니다. */
    private fun onLyingConfirmed(event: PendingEvent) {
        Log.i(TAG, "장시간 누움 확정")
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
            // 자기 기기가 감지한 사건: 응답의 사건 ID로 사건 모드를 시작합니다(이슈 #122 할 일 1번).
            val incidentId = result.incidentId
            if (result.isIncidentMode && incidentId != null) {
                incidentMode.start(incidentId, System.currentTimeMillis())
                statePoller?.pollNow()
            }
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
        activity?.discard()
        activity = null
        clearActivity(this)
        // 줄에 남은 쌓기가 지운 뒤에 쓰지 않게, 보내기 스레드에서도 한 번 더 비웁니다.
        activitySender?.revokeToken()
        activitySender?.shutdown()
        activitySender = null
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

    /** 데모 화면에 보일 의심 점수(이벤트 본문의 `payload.score`). 읽지 못하면 `null` */
    private fun fallScoreOf(event: PendingEvent): Double? =
        runCatching { JSONObject(event.body).optJSONObject("payload")?.optDouble("score")?.takeIf { !it.isNaN() } }.getOrNull()

    override fun onDestroy() {
        DemoInput.onServiceStopped()
        DetectionStatus.onServiceStopped()
        super.onDestroy()
        eventSender?.shutdown()
        eventSender = null
        activity?.shutdown()
        activity = null
        activitySender?.shutdown()
        activitySender = null
        configSync?.shutdown()
        configSync = null
        heartbeatScheduler?.shutdown()
        heartbeatScheduler = null
        DeviceCommand.checkStateHandler = null
        statePoller?.shutdown()
        statePoller = null
        realtime?.shutdown()
        realtime = null
        liveStream = null
        livePublisher?.shutdown()
        livePublisher = null
        active = null
        mainHandler.removeCallbacksAndMessages(null)
        closeAnalyzer()
        cameraExecutor.shutdown()
        shadowScorer.close()
        shadowExecutor.shutdown()
        wakeLock?.takeIf { it.isHeld }?.release()
        wakeLock = null
    }

    companion object {
        private const val TAG = "DetectionService"
        private const val WAKE_LOCK_TAG = "carenote:detection"
        private const val OUTBOX_DIR = "event_outbox"
        private const val ACTIVITY_OUTBOX_DIR = "activity_outbox"
        private const val ACTIVITY_CURRENT_FILE = "activity_current"
        private const val SHADOW_MODEL_DIR = "shadow-model"

        /** 섀도 점수를 남겨 두는 시간: 낙상 이벤트 `clip`이 끝날 때까지 걸릴 수 있는 시간의 배수(메모리 정리용, 판정과 무관) */
        private const val SHADOW_HISTORY_MARGIN = 2.0 // 숫자 허용: 메모리 정리 여유(설정값 아님)

        private fun shadowModelStoreOf(context: Context) = ShadowModelStore(File(context.noBackupFilesDir, SHADOW_MODEL_DIR))

        private fun outboxOf(context: Context) = EventOutbox(File(context.noBackupFilesDir, OUTBOX_DIR), KeystoreSealer())

        /** 감지 서비스 밖(설치 확인 `DT-030`)에서 401 `DEVICE_TOKEN_REVOKED`를 받았을 때 보관함을 비웁니다(G-54). */
        fun clearOutbox(context: Context) {
            outboxOf(context).clear()
            clearActivity(context)
        }

        /** 활동 요약 보관함은 24시간치(시간마다 하나)를 둡니다(03 F-DET-06 4번). */
        private fun activityOutboxOf(context: Context) = EventOutbox(
            File(context.noBackupFilesDir, ACTIVITY_OUTBOX_DIR),
            KeystoreSealer(),
            TimeUnit.MILLISECONDS.toHours(OutboxPolicy.MAX_AGE_MS).toInt(),
        )

        private fun activityStoreOf(context: Context) = ActivityStore(File(context.noBackupFilesDir, ACTIVITY_CURRENT_FILE), KeystoreSealer())

        private fun clearActivity(context: Context) {
            activityOutboxOf(context).clear()
            activityStoreOf(context).clear()
        }

        /** 화면이 보이는 동안(설치 완료, 감지 화면) 부릅니다. 카메라 포그라운드 서비스는 앱이 보일 때만 시작할 수 있습니다. */
        fun start(context: Context) {
            ContextCompat.startForegroundService(context, Intent(context, DetectionService::class.java))
        }
    }
}
