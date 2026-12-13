package cloud.carenoteai.detect.pages

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.util.Log
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.config.InvalidDeviceConfigException
import cloud.carenoteai.detect.pose.PoseAnalyzer
import cloud.carenoteai.detect.service.DetectionService
import cloud.carenoteai.detect.service.DetectionState
import cloud.carenoteai.detect.storage.DeviceCredentialStore
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * `DT-030` 설치 확인(이슈 #96 할 일 3~5번).
 * - 카메라 미리 보기에 스켈레톤을 겹쳐 보여 줍니다. 미리 보기는 이 화면에서만 씁니다.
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
    private var state = InstallCheckState(hasTarget = false, isConfigOk = false, isHomeConfirmed = false)
    private val analysisExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private var analyzer: PoseAnalyzer? = null
    private var cameraProvider: ProcessCameraProvider? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_dt030)
        previewView = findViewById(R.id.preview)
        overlay = findViewById(R.id.skeleton_overlay)
        completeButton = findViewById(R.id.button_complete)
        confirmButton = findViewById(R.id.button_confirm_home)
        reRegisterButton = findViewById(R.id.button_register_again)
        recognitionText = findViewById(R.id.text_recognition)

        val target = InstallTargetHolder.current
        findViewById<TextView>(R.id.text_recipient_name).text = target?.recipientName ?: getString(R.string.dt030_target_unknown)
        findViewById<TextView>(R.id.text_recipient_address).text = target?.addressRegion.orEmpty()
        state = state.copy(hasTarget = target != null)

        confirmButton.setOnClickListener { render(state.copy(isHomeConfirmed = true)) }
        completeButton.setOnClickListener { if (state.canComplete) completeInstall() }
        // 대상자 정보가 없으면 "이 댁이 맞습니까"를 확인할 수 없으므로 저장한 토큰을 지우고 다시 등록합니다.
        // 서버에 남은 기기 행은 관리자가 폐기합니다(PR 본문).
        reRegisterButton.setOnClickListener {
            DeviceCredentialStore(this).clear()
            startActivity(DT020RegisterActivity.registerAgainIntent(this))
            finish()
        }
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
        startPreview()
    }

    private fun startPreview() {
        if (analyzer != null) {
            return
        }
        val config = try {
            DeviceConfigRepository(this).current()
        } catch (e: InvalidDeviceConfigException) {
            findViewById<TextView>(R.id.text_error).setText(R.string.error_config_unavailable)
            render(state.copy(isConfigOk = false))
            return
        }
        render(state.copy(isConfigOk = true))
        val poseAnalyzer = PoseAnalyzer(this, config.inferenceFps) { frame ->
            overlay.post {
                overlay.setPose(frame)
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
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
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
    }

    private companion object {
        const val TAG = "DT030"
    }
}
