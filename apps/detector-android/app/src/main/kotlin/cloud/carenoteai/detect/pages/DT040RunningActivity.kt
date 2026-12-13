package cloud.carenoteai.detect.pages

import android.Manifest
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.View
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.core.content.ContextCompat
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.config.DeviceConfig
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.config.InvalidDeviceConfigException
import cloud.carenoteai.detect.service.DetectionService
import cloud.carenoteai.detect.service.DetectionState
import cloud.carenoteai.detect.service.DetectionStatus

/**
 * `DT-040` 감지 중 화면. 화면이 보일 때마다 감지 서비스를 시작합니다(이미 돌면 그대로).
 * 재부팅 뒤에는 [cloud.carenoteai.detect.service.BootReceiver]가 이 화면을 띄워 서비스를 다시 켭니다.
 *
 * 화면 구석을 길게 누르면 숨은 메뉴가 열립니다(돌봄 대상자가 실수로 열지 않게, 05장 `DT-040`). 길게 누르는 시간은 시스템 기본값입니다.
 * 메뉴 항목 `DT-050`은 #118, `DT-090`(허용된 기기만)은 #162가 더합니다.
 */
class DT040RunningActivity : ComponentActivity() {
    private lateinit var statusText: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 재부팅 뒤 잠금 화면 위에서도 보여야 서비스를 시작할 수 있습니다.
        setShowWhenLocked(true)
        setContentView(R.layout.activity_dt040)
        statusText = findViewById(R.id.text_status)
        findViewById<View>(R.id.hidden_menu_corner).setOnLongClickListener {
            showHiddenMenu()
            true
        }
    }

    override fun onResume() {
        super.onResume()
        if (!DetectionState(this).isDetectionStarted) {
            startActivity(Intent(this, DT010PermissionActivity::class.java))
            finish()
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            statusText.setText(R.string.error_camera_unavailable)
            return
        }
        val config = loadConfig()
        if (config == null) {
            // 설정이 없으면 감지를 시작하지 않고 연결 오류를 보입니다(이슈 #96 할 일 8번).
            statusText.setText(R.string.error_config_unavailable)
            return
        }
        statusText.setText(R.string.dt040_running)
        DetectionService.start(this)
    }

    private fun loadConfig(): DeviceConfig? = try {
        DeviceConfigRepository(this).checked()
    } catch (e: InvalidDeviceConfigException) {
        null
    }

    private fun showHiddenMenu() {
        val config = loadConfig()
        val lines = listOf(
            getString(if (DetectionStatus.isServiceRunning) R.string.menu_service_running else R.string.menu_service_stopped),
            getString(
                when (config?.source) {
                    DeviceConfig.Source.SERVER -> R.string.menu_config_server
                    DeviceConfig.Source.BUILD_DEFAULT -> R.string.menu_config_build_default
                    null -> R.string.error_config_unavailable
                },
            ),
        )
        AlertDialog.Builder(this)
            .setTitle(R.string.menu_title)
            .setMessage(lines.joinToString("\n"))
            .setPositiveButton(R.string.menu_close, null)
            .show()
    }

    companion object {
        /** 재부팅 뒤 수신기가 화면을 띄울 때 씁니다. */
        fun restartIntent(context: Context): Intent =
            Intent(context, DT040RunningActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
}
