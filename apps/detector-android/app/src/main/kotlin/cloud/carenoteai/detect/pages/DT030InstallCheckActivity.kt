package cloud.carenoteai.detect.pages

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.BuildConfig
import cloud.carenoteai.detect.api.CalibrationResult
import cloud.carenoteai.detect.api.DeviceCalibrationApi
import cloud.carenoteai.detect.api.DeviceConfigApi
import cloud.carenoteai.detect.config.ConfigSyncOutcome
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.config.DeviceConfigSync
import cloud.carenoteai.detect.outbox.RetryBackoff
import cloud.carenoteai.detect.pose.PoseAnalyzer
import cloud.carenoteai.detect.service.DETECTION_CAMERA
import cloud.carenoteai.detect.service.DetectionService
import cloud.carenoteai.detect.service.DetectionState
import cloud.carenoteai.detect.storage.DeviceCredentialStore
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * `DT-030` 설치 확인(이슈 #96 할 일 3~5번).
 * - 카메라 미리 보기에 스켈레톤을 겹쳐 보여 줍니다. 미리 보기는 이 화면에서만 씁니다.
 * - 서버 감지 설정을 받은 뒤에만 미리 보기를 열고 "설치 완료"를 켭니다(02 F-DEV-06 3번, 이슈 #627).
 * - 대상자 이름과 동까지의 주소를 보여 주고 "이 댁이 맞습니까"를 확인받습니다. 확인 전에는 "설치 완료"를 누를 수 없습니다.
 * - "설치 완료"를 누르면 이름·주소를 메모리에서 지우고, 감지를 켜고, `DT-040`으로 갑니다.
 */
class DT030InstallCheckActivity : ComponentActivity() {
    private lateinit var previewView: PreviewView
    private lateinit var overlay: SkeletonOverlayView
    private lateinit var completeButton: Button
    private lateinit var confirmButton: Button
    private lateinit var reRegisterButton: Button
    private lateinit var recognitionText: TextView
    private lateinit var floorLine: FloorLineView
    private lateinit var saveFloorButton: Button
    private lateinit var floorStatusText: TextView
    private var state = InstallCheckState(hasTarget = false, isConfigOk = false, isHomeConfirmed = false)
    private val analysisExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val configExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var configFailures = 0
    private val configGeneration = RequestGeneration()
    private var analyzer: PoseAnalyzer? = null
    private var cameraProvider: ProcessCameraProvider? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_dt030)
        fitSystemBars(isDarkBackground = false)
        previewView = findViewById(R.id.preview)
        overlay = findViewById(R.id.skeleton_overlay)
        // 전면 카메라 미리 보기(PreviewView)는 좌우가 뒤집혀 보이므로 관절도 맞춥니다.
        overlay.isMirrored = true
        completeButton = findViewById(R.id.button_complete)
        confirmButton = findViewById(R.id.button_confirm_home)
        reRegisterButton = findViewById(R.id.button_register_again)
        recognitionText = findViewById(R.id.text_recognition)
        floorLine = findViewById(R.id.floor_line)
        saveFloorButton = findViewById(R.id.button_save_floor)
        floorStatusText = findViewById(R.id.text_floor_status)
        floorLine.onChanged = {
            saveFloorButton.isEnabled = true
            floorStatusText.text = ""
        }
        saveFloorButton.setOnClickListener { saveFloorLine() }

        val target = InstallTargetHolder.current
        findViewById<TextView>(R.id.text_recipient_name).text = target?.recipientName ?: getString(R.string.dt030_target_unknown)
        findViewById<TextView>(R.id.text_recipient_address).text = target?.addressRegion.orEmpty()
        state = state.copy(hasTarget = target != null)

        confirmButton.setOnClickListener { render(state.copy(isHomeConfirmed = true)) }
        completeButton.setOnClickListener { if (state.canComplete) completeInstall() }
        // 대상자 정보가 없으면 "이 댁이 맞습니까"를 확인할 수 없으므로 저장한 토큰을 지우고 다시 등록합니다.
        // 서버에 남은 기기 행은 관리자가 폐기합니다(PR 본문).
        reRegisterButton.setOnClickListener { registerAgain() }
        render(state)
    }

    private fun render(next: InstallCheckState) {
        state = next
        confirmButton.isEnabled = next.canConfirmHome
        if (next.isHomeConfirmed) {
            confirmButton.setText(R.string.dt030_home_confirmed)
        }
        completeButton.isEnabled = next.canComplete
        reRegisterButton.visibility = if (next.needsReRegister) View.VISIBLE else View.GONE
        findViewById<TextView>(R.id.text_register_again).visibility = if (next.needsReRegister) View.VISIBLE else View.GONE
    }

    private fun showRecognition(recognition: RecognitionState) {
        recognitionText.setText(
            when (recognition) {
                RecognitionState.VISIBLE -> R.string.dt030_recognition_visible
                RecognitionState.PARTLY_HIDDEN -> R.string.dt030_recognition_partly_hidden
                RecognitionState.NO_PERSON -> R.string.dt030_recognition_no_person
            },
        )
    }

    override fun onStart() {
        super.onStart()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            startActivity(Intent(this, DT010PermissionActivity::class.java))
            finish()
            return
        }
        configFailures = 0
        fetchConfig(configGeneration.next())
    }

    override fun onStop() {
        super.onStop()
        // 가려진 뒤 도착한 받기 결과는 버리고(재시도 예약·미리 보기 열기 없음), 예약한 재시도도 지웁니다.
        configGeneration.invalidate()
        mainHandler.removeCallbacksAndMessages(null)
    }

    /**
     * 서버 설정을 받습니다(02 F-DEV-06 1번, 이슈 #627 할 일 3번). 받으면 그 추론 fps로 미리 보기를 엽니다.
     * 받지 못했으면 연결 오류를 보이고 "설치 완료"를 막은 채, 재전송과 같은 간격([RetryBackoff])으로 다시 받습니다.
     * 저장한 설정이 있으면(다시 연 경우) 받지 못해도 그 설정을 씁니다.
     */
    private fun fetchConfig(generation: Int) {
        val repository = DeviceConfigRepository(this)
        val credentials = DeviceCredentialStore(this).load()
        val transport = DeviceConfigApi(BuildConfig.VERSION_NAME)
        configExecutor.execute {
            val outcome = DeviceConfigSync.syncOnce(repository, transport, credentials)
            runOnUiThread { onConfigOutcome(generation, outcome) }
        }
    }

    private fun onConfigOutcome(generation: Int, outcome: ConfigSyncOutcome) {
        if (isFinishing || isDestroyed || !configGeneration.isCurrent(generation)) return
        val settings = when (outcome) {
            is ConfigSyncOutcome.Updated -> outcome.settings
            is ConfigSyncOutcome.Kept -> outcome.last
            ConfigSyncOutcome.TokenRevoked -> {
                // 이벤트 전송(#623)의 폐기 처리와 같이 보관함도 비웁니다.
                DetectionService.clearOutbox(this)
                registerAgain()
                return
            }
            ConfigSyncOutcome.NotRegistered -> null
        }
        if (settings == null) {
            findViewById<TextView>(R.id.text_error).setText(R.string.error_config_unavailable)
            render(state.copy(isConfigOk = false))
            if (outcome is ConfigSyncOutcome.Kept) {
                configFailures++
                mainHandler.postDelayed({ fetchConfig(generation) }, RetryBackoff.delayMs(configFailures))
            }
            return
        }
        configFailures = 0
        findViewById<TextView>(R.id.text_error).text = ""
        render(state.copy(isConfigOk = true))
        // 저장해 둔 기준선이 있으면 그 자리에 보여 줍니다. 사용자가 이미 끌었으면 건드리지 않습니다.
        settings.floorLineY?.let { floorLine.showSaved(it.toFloat()) }
        startPreview(settings.device.inferenceFps)
    }

    /**
     * 바닥 기준선을 저장합니다(02 F-DEV-03, `PUT /devices/{deviceId}/calibration`). 저장하면 설정을 한 번 더 받아 저장소의 값도 맞춥니다.
     * 감지 서비스는 다음 설정 받기에서 이 값을 읽습니다. 맞추지 않고 설치를 마쳐도 됩니다(기준선이 없으면 바닥 기준만 건너뜀, G-09).
     */
    private fun saveFloorLine() {
        val value = floorLine.ratio ?: return
        val credentials = DeviceCredentialStore(this).load() ?: return
        saveFloorButton.isEnabled = false
        configExecutor.execute {
            val result = DeviceCalibrationApi(BuildConfig.VERSION_NAME).save(credentials, value.toDouble())
            if (result is CalibrationResult.Saved) {
                DeviceConfigSync.syncOnce(DeviceConfigRepository(this), DeviceConfigApi(BuildConfig.VERSION_NAME), credentials)
            }
            runOnUiThread { onFloorLineSaved(result) }
        }
    }

    private fun onFloorLineSaved(result: CalibrationResult) {
        if (isFinishing || isDestroyed) return
        when (result) {
            is CalibrationResult.Saved -> floorStatusText.setText(R.string.dt030_floor_saved)
            CalibrationResult.TokenRevoked -> {
                DetectionService.clearOutbox(this)
                registerAgain()
            }
            is CalibrationResult.Failed -> {
                floorStatusText.setText(R.string.dt030_floor_failed)
                saveFloorButton.isEnabled = true
            }
        }
    }

    /** 폐기된 토큰이거나 대상자 정보가 없음: 저장한 토큰과 설정을 지우고 다시 등록합니다. */
    private fun registerAgain() {
        DeviceCredentialStore(this).clear()
        DeviceConfigRepository(this).clear()
        startActivity(DT020RegisterActivity.registerAgainIntent(this))
        finish()
    }

    private fun startPreview(inferenceFps: Int) {
        if (analyzer != null) {
            return
        }
        val poseAnalyzer = PoseAnalyzer(this, inferenceFps) { frame ->
            overlay.post {
                overlay.setPose(frame)
                floorLine.setImageSize(frame.imageWidth, frame.imageHeight)
                showRecognition(RecognitionState.of(frame.landmarks))
            }
        }
        analyzer = poseAnalyzer
        val providerFuture = ProcessCameraProvider.getInstance(this)
        providerFuture.addListener({
            val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888)
                .build()
                .also { it.setAnalyzer(analysisExecutor, poseAnalyzer) }
            try {
                val provider = providerFuture.get()
                provider.unbindAll()
                provider.bindToLifecycle(this, DETECTION_CAMERA, preview, analysis)
                cameraProvider = provider
            } catch (e: Exception) {
                Log.w(TAG, "카메라를 열지 못함: ${e.javaClass.simpleName}")
                findViewById<TextView>(R.id.text_error).setText(R.string.error_camera_unavailable)
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun completeInstall() {
        if (!state.canComplete) {
            return
        }
        // 미리 보기를 닫고 감지 서비스가 카메라를 이어받습니다.
        cameraProvider?.unbindAll()
        InstallTargetHolder.current = null
        DetectionState(this).isDetectionStarted = true
        DetectionService.start(this)
        startActivity(
            Intent(this, DT040RunningActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
        )
        finish()
    }

    override fun onDestroy() {
        super.onDestroy()
        val current = analyzer
        analyzer = null
        analysisExecutor.execute { current?.close() }
        analysisExecutor.shutdown()
        configExecutor.shutdown()
    }

    private companion object {
        const val TAG = "DT030"
    }
}
