package cloud.carenoteai.detect.pages

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.util.Log
import android.view.View
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.annotation.StringRes
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import cloud.carenoteai.detect.BuildConfig
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.api.DeviceRegistrationApi
import cloud.carenoteai.detect.api.QrPayload
import cloud.carenoteai.detect.api.RegistrationResult
import cloud.carenoteai.detect.storage.DeviceCredentialStore
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * `DT-020` QR 등록(이슈 #96 할 일 2번). QR을 찍어 등록 코드를 기기 토큰으로 바꾸고(`POST /devices`),
 * 토큰은 기기 암호화 저장소에 둡니다. 대상자 이름·주소는 메모리([InstallTargetHolder])로만 설치 확인 화면에 넘깁니다.
 * 한 코드로 1대만 등록됩니다(서버가 409로 막음).
 * FCM 토큰은 감지 앱용 Firebase 설정(google-services.json)이 들어오기 전이라 `null`로 보냅니다(계약이 null 허용).
 */
class DT020RegisterActivity : ComponentActivity() {
    private lateinit var previewView: PreviewView
    private lateinit var statusText: TextView
    private val cameraExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val networkExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val qrAnalyzer = QrAnalyzer { text -> runOnUiThread { onQrText(text) } }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_dt020)
        previewView = findViewById(R.id.preview)
        statusText = findViewById(R.id.text_status)
        if (intent.getBooleanExtra(EXTRA_REGISTER_AGAIN, false)) {
            showStatus(R.string.dt020_register_again)
        }
        val devButton = findViewById<Button>(R.id.button_dev_skip_register)
        if (BuildConfig.DEBUG) {
            devButton.setOnClickListener {
                // 개발 빌드 전용: 가상 대상자로 설치 확인·상시 구동을 에뮬레이터에서 보려는 것
                InstallTargetHolder.current = InstallTarget(getString(R.string.dev_fake_recipient_name), getString(R.string.dev_fake_recipient_address))
                startActivity(Intent(this, DT030InstallCheckActivity::class.java))
            }
        } else {
            devButton.visibility = View.GONE
        }
    }

    override fun onStart() {
        super.onStart()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            startActivity(Intent(this, DT010PermissionActivity::class.java))
            finish()
            return
        }
        startCamera()
    }

    private fun startCamera() {
        val providerFuture = ProcessCameraProvider.getInstance(this)
        providerFuture.addListener({
            val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()
                .also { it.setAnalyzer(cameraExecutor, qrAnalyzer) }
            try {
                val provider = providerFuture.get()
                provider.unbindAll()
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
            } catch (e: Exception) {
                Log.w(TAG, "카메라를 열지 못함: ${e.javaClass.simpleName}")
                showStatus(R.string.error_camera_unavailable)
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun onQrText(text: String) {
        val payload = QrPayload.parse(text, allowCleartext = BuildConfig.DEBUG)
        if (payload == null) {
            showStatus(R.string.dt020_invalid_qr)
            qrAnalyzer.reset()
            return
        }
        showStatus(R.string.dt020_registering)
        networkExecutor.execute {
            val result = DeviceRegistrationApi().register(payload.serverUrl, payload.code, fcmToken = null, appVersion = BuildConfig.VERSION_NAME)
            runOnUiThread { onResult(payload, result) }
        }
    }

    private fun onResult(payload: QrPayload, result: RegistrationResult) {
        when (result) {
            is RegistrationResult.Success -> {
                val registration = result.registration
                DeviceCredentialStore(this).save(DeviceCredentials(payload.serverUrl, registration.deviceId, registration.deviceToken))
                InstallTargetHolder.current = InstallTarget(registration.recipientName, registration.recipientAddressRegion)
                Toast.makeText(this, getString(R.string.dt020_registered, registration.label), Toast.LENGTH_LONG).show()
                startActivity(Intent(this, DT030InstallCheckActivity::class.java))
                finish()
            }
            is RegistrationResult.Rejected -> {
                showStatus(
                    when (result.code) {
                        "REGISTRATION_CODE_USED" -> R.string.dt020_code_used
                        "REGISTRATION_CODE_EXPIRED" -> R.string.dt020_code_expired
                        else -> R.string.dt020_register_failed
                    },
                )
                qrAnalyzer.reset()
            }
            RegistrationResult.NetworkError -> {
                showStatus(R.string.dt020_network_error)
                qrAnalyzer.reset()
            }
        }
    }

    private fun showStatus(@StringRes message: Int) {
        statusText.setText(message)
    }

    override fun onDestroy() {
        super.onDestroy()
        cameraExecutor.shutdown()
        networkExecutor.shutdown()
    }

    companion object {
        private const val TAG = "DT020"
        private const val EXTRA_REGISTER_AGAIN = "register_again"

        /** 다시 등록이 필요할 때(설치 확인 전 대상자 정보 없음, 뒤에 토큰 폐기 #101 등) */
        fun registerAgainIntent(context: Context): Intent =
            Intent(context, DT020RegisterActivity::class.java).putExtra(EXTRA_REGISTER_AGAIN, true)
    }
}
