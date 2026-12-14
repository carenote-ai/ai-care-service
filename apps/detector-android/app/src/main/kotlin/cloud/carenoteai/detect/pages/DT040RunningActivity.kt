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
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.service.DetectionService
import cloud.carenoteai.detect.service.DetectionState
import cloud.carenoteai.detect.service.DetectionStatus
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * `DT-040` 감지 중 화면. 화면이 보일 때마다 감지 서비스를 시작합니다(이미 돌면 그대로).
 * 재부팅 뒤에는 [cloud.carenoteai.detect.service.BootReceiver]가 이 화면을 띄워 서비스를 다시 켭니다.
 *
 * 화면 구석을 길게 누르면 숨은 메뉴가 열립니다(돌봄 대상자가 실수로 열지 않게, 05장 `DT-040`). 길게 누르는 시간은 시스템 기본값입니다.
 * 메뉴 항목 `DT-050`은 #118, `DT-090`(허용된 기기만)은 #162가 더합니다.
 */
class DT040RunningActivity : ComponentActivity() {
    private lateinit var statusText: TextView
    private val configReader: ExecutorService = Executors.newSingleThreadExecutor()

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
        // 설정은 감지 서비스가 받습니다. 한 번도 받지 못했으면 서비스는 카메라를 열지 않고, 이 화면은 연결 오류를 보입니다(02 F-DEV-06 3번).
        DetectionService.start(this)
        DetectionStatus.onConfigAppliedListener = ::renderStatus
        renderStatus()
    }

    override fun onPause() {
        super.onPause()
        DetectionStatus.onConfigAppliedListener = null
    }

    /** 적용된 설정이 있으면 바로, 없으면 저장한 설정이 있는지 화면 스레드 밖에서 읽어 보인 뒤 표시합니다. */
    private fun renderStatus() {
        if (DetectionStatus.appliedConfigVersion != null) {
            statusText.setText(R.string.dt040_running)
            return
        }
        val repository = DeviceConfigRepository(this)
        configReader.execute {
            val hasStored = repository.currentOrNull() != null
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                val hasConfig = hasStored || DetectionStatus.appliedConfigVersion != null
                statusText.setText(if (hasConfig) R.string.dt040_running else R.string.error_config_unavailable)
            }
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        configReader.shutdown()
    }

    private fun showHiddenMenu() {
        val version = DetectionStatus.appliedConfigVersion
        val lines = listOf(
            getString(if (DetectionStatus.isServiceRunning) R.string.menu_service_running else R.string.menu_service_stopped),
            if (version != null) getString(R.string.menu_config_server, version) else getString(R.string.error_config_unavailable),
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
