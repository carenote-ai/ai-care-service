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

    private val requestPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { refresh() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_dt010)
        buttons = mapOf(
            RequiredPermission.CAMERA to findViewById(R.id.button_camera),
            RequiredPermission.NOTIFICATION to findViewById(R.id.button_notification),
            RequiredPermission.BATTERY_OPTIMIZATION to findViewById(R.id.button_battery),
            RequiredPermission.OVERLAY to findViewById(R.id.button_overlay),
        )
        buttons.forEach { (permission, button) -> button.setOnClickListener { request(permission) } }
        nextButton = findViewById(R.id.button_next)
        nextButton.setOnClickListener {
            // 등록은 했지만 설치 완료 전에 앱이 다시 열린 경우는 설치 확인으로 바로 갑니다(이름·주소는 저장하지 않아 다시 볼 수 없음).
            val next = if (DeviceCredentialStore(this).load() != null) DT030InstallCheckActivity::class.java else DT020RegisterActivity::class.java
            startActivity(Intent(this, next))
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
