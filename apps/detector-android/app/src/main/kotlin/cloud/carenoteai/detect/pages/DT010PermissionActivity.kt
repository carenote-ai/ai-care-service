package cloud.carenoteai.detect.pages

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.widget.Button
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.service.DetectionState
import cloud.carenoteai.detect.storage.DeviceCredentialStore

/**
 * `DT-010` 권한 요청. 처음 열면 카메라, 알림, 절전 모드 제외를 요청합니다(이슈 #96 할 일 1번).
 * 재부팅 뒤 감지 화면을 사람 손 없이 띄우려고 "다른 앱 위에 표시"도 요청합니다(이슈에 없는 항목 — PR 본문).
 * 감지를 이미 켰으면 바로 `DT-040`으로 갑니다.
 */
class DT010PermissionActivity : ComponentActivity() {
    private lateinit var buttons: Map<RequiredPermission, Button>
    private lateinit var nextButton: Button

    /** 이 화면에서 한 번 요청했다가 거부된 권한. 다시 누르면 기기 설정 화면으로 보냅니다(05장 `DT-010`). */
    private val askedOnce = mutableSetOf<RequiredPermission>()

    private val requestPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { refresh() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_dt010)
        fitSystemBars(isDarkBackground = false)
        buttons = mapOf(
            RequiredPermission.CAMERA to findViewById(R.id.button_camera),
            RequiredPermission.NOTIFICATION to findViewById(R.id.button_notification),
            RequiredPermission.BATTERY_OPTIMIZATION to findViewById(R.id.button_battery),
            RequiredPermission.OVERLAY to findViewById(R.id.button_overlay),
        )
        buttons.forEach { (permission, button) -> button.setOnClickListener { request(permission) } }
        nextButton = findViewById(R.id.button_next)
        nextButton.setOnClickListener {
            val store = DeviceCredentialStore(this)
            when (NextAfterPermissions.of(hasCredentials = store.load() != null, hasTarget = InstallTargetHolder.current != null)) {
                NextAfterPermissions.REGISTER -> startActivity(Intent(this, DT020RegisterActivity::class.java))
                NextAfterPermissions.INSTALL_CHECK -> startActivity(Intent(this, DT030InstallCheckActivity::class.java))
                // 등록 뒤 설치 완료 전에 앱이 다시 열림: 이름·주소를 저장하지 않아 "이 댁이 맞습니까"를 다시 볼 수 없으므로 다시 등록합니다.
                NextAfterPermissions.REGISTER_AGAIN -> {
                    store.clear()
                    startActivity(DT020RegisterActivity.registerAgainIntent(this))
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (DetectionState(this).isDetectionStarted && PermissionChecklist.missing(granted()).isEmpty()) {
            startActivity(Intent(this, DT040RunningActivity::class.java))
            finish()
            return
        }
        refresh()
    }

    private fun refresh() {
        val granted = granted()
        buttons.forEach { (permission, button) ->
            val isGranted = granted[permission] == true
            button.isEnabled = !isGranted
            button.text = getString(if (isGranted) grantedLabelOf(permission) else requestLabelOf(permission))
        }
        nextButton.isEnabled = PermissionChecklist.missing(granted).isEmpty()
    }

    private fun granted(): Map<RequiredPermission, Boolean> = mapOf(
        RequiredPermission.CAMERA to isGranted(Manifest.permission.CAMERA),
        RequiredPermission.NOTIFICATION to (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || isGranted(Manifest.permission.POST_NOTIFICATIONS)),
        RequiredPermission.BATTERY_OPTIMIZATION to getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName),
        RequiredPermission.OVERLAY to Settings.canDrawOverlays(this),
    )

    private fun isGranted(permission: String) =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    // 감지 폰 전용 앱이라 절전 모드 제외를 직접 요청합니다(F-DEV-07).
    @SuppressLint("BatteryLife")
    private fun request(permission: RequiredPermission) {
        val packageUri = "package:$packageName".toUri()
        if ((permission == RequiredPermission.CAMERA || permission == RequiredPermission.NOTIFICATION) && !askedOnce.add(permission)) {
            // 거부한 권한은 기기 설정의 앱 정보 화면에서 켭니다.
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri))
            return
        }
        when (permission) {
            RequiredPermission.CAMERA -> requestPermission.launch(Manifest.permission.CAMERA)
            RequiredPermission.NOTIFICATION -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                requestPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
            RequiredPermission.BATTERY_OPTIMIZATION ->
                startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, packageUri))
            RequiredPermission.OVERLAY ->
                startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, packageUri))
        }
    }

    private fun requestLabelOf(permission: RequiredPermission) = when (permission) {
        RequiredPermission.CAMERA -> R.string.dt010_request_camera
        RequiredPermission.NOTIFICATION -> R.string.dt010_request_notification
        RequiredPermission.BATTERY_OPTIMIZATION -> R.string.dt010_request_battery
        RequiredPermission.OVERLAY -> R.string.dt010_request_overlay
    }

    private fun grantedLabelOf(permission: RequiredPermission) = when (permission) {
        RequiredPermission.CAMERA -> R.string.dt010_granted_camera
        RequiredPermission.NOTIFICATION -> R.string.dt010_granted_notification
        RequiredPermission.BATTERY_OPTIMIZATION -> R.string.dt010_granted_battery
        RequiredPermission.OVERLAY -> R.string.dt010_granted_overlay
    }
}
