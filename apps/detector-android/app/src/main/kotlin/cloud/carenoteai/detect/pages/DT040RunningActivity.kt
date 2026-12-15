package cloud.carenoteai.detect.pages

import android.Manifest
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.core.content.ContextCompat
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.service.DetectionService
import cloud.carenoteai.detect.service.DetectionState
import cloud.carenoteai.detect.service.DetectionStatus
import cloud.carenoteai.detect.service.SkeletonSnapshot
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * `DT-040` 감지 중 화면. 화면이 보일 때마다 감지 서비스를 시작합니다(이미 돌면 그대로).
 * 재부팅 뒤에는 [cloud.carenoteai.detect.service.BootReceiver]가 이 화면을 띄워 서비스를 다시 켭니다.
 *
 * 화면 구석을 길게 누르면 숨은 메뉴가 열립니다(돌봄 대상자가 실수로 열지 않게, 05장 `DT-040`). 길게 누르는 시간은 시스템 기본값입니다.
 * 메뉴 항목 "기기 상태"는 `DT-050`(#118)을 엽니다. `DT-090`(허용된 기기만)은 #162가 더합니다.
 *
 * 숨은 메뉴의 "스켈레톤 보기"(이슈 #661)를 켜면 검은 배경 위에 관절 선과 사람 감지 여부·추론 fps·자세만 그립니다. 카메라 영상은 그리지 않습니다.
 * 켜짐 상태는 이 화면 객체에만 두고 저장하지 않아, 앱을 다시 켜면 꺼진 상태로 시작합니다. 화면이 안 보이면(`onPause`) 감지 서비스에서 값을 받지 않습니다.
 *
 * 낙상을 확정하면 화면 위쪽에 빨간 "낙상 감지" 띠를 [FALL_ALERT_SHOW_MS] 동안 보이고, 스켈레톤 보기에서는 그동안 관절 선·점도 빨강으로 바꿉니다.
 * 시간이 지나면 띠를 숨기고 선 색을 되돌립니다. 그 사이 낙상을 또 확정하면 그때부터 다시 셉니다. 평소 감지 중에는 보이지 않습니다.
 *
 * 받은 설정의 낙상 감지 민감도는 `fall.requireLying` 값으로 "시연(앉아도 감지)"·"일반(누움 확인)"만 나눠(#730) 숨은 메뉴와 스켈레톤 보기의 작은 글씨에만 보입니다.
 * 평소 감지 화면에는 보이지 않습니다(대상자에게 필요 없는 정보).
 *
 * 사건 모드 동안에는 "담당자가 확인하고 있습니다"를, 영상을 보내는 동안에는 "지금 영상을 담당자에게 보내고 있습니다. 저장하지 않습니다"를 함께 보입니다(05장 `DT-040` 4번, 이슈 #122).
 */
class DT040RunningActivity : ComponentActivity() {
    private lateinit var statusText: TextView
    private lateinit var skeletonPanel: View
    private lateinit var skeletonOverlay: SkeletonOverlayView
    private lateinit var skeletonInfo: TextView
    private lateinit var fallAlert: TextView
    private val renderFallAlertTask = Runnable(::renderFallAlert)
    private val skeletonPreview = DetectionStatus.skeletonPreview
    private var isSkeletonOn = false
    private var isScreenShown = false
    private val drawLatestSkeleton = Runnable { skeletonPreview.take()?.let(::renderSkeleton) }
    private val configReader: ExecutorService = Executors.newSingleThreadExecutor()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 재부팅 뒤 잠금 화면 위에서도 보여야 서비스를 시작할 수 있습니다.
        setShowWhenLocked(true)
        setContentView(R.layout.activity_dt040)
        fitSystemBars(isDarkBackground = true)
        statusText = findViewById(R.id.text_status)
        skeletonPanel = findViewById(R.id.skeleton_panel)
        skeletonOverlay = findViewById(R.id.skeleton_overlay)
        skeletonInfo = findViewById(R.id.text_skeleton_info)
        fallAlert = findViewById(R.id.text_fall_alert)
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
        DetectionStatus.onIncidentChangedListener = { runOnUiThread(::renderStatus) }
        DetectionStatus.onFallDetectedListener = { runOnUiThread(::renderFallAlert) }
        renderStatus()
        renderFallAlert()
        isScreenShown = true
        updateSkeletonReceiving()
    }

    override fun onPause() {
        super.onPause()
        DetectionStatus.onConfigAppliedListener = null
        DetectionStatus.onIncidentChangedListener = null
        DetectionStatus.onFallDetectedListener = null
        fallAlert.removeCallbacks(renderFallAlertTask)
        isScreenShown = false
        updateSkeletonReceiving()
    }

    private fun setSkeletonOn(on: Boolean) {
        isSkeletonOn = on
        skeletonPanel.visibility = if (on) View.VISIBLE else View.GONE
        updateSkeletonReceiving()
    }

    /** 화면이 보이고 스켈레톤 보기가 켜져 있을 때만 감지 서비스의 값을 받고, 아니면 떼고 그리던 것을 지웁니다. */
    private fun updateSkeletonReceiving() {
        if (isScreenShown && isSkeletonOn) {
            if (!skeletonPreview.isAttached) {
                // 첫 값이 오기 전(설정을 받기 전, 카메라가 아직 프레임을 주지 않거나 열지 못함)에는 빈 검은 화면 대신 기다리는 중임을 보입니다.
                skeletonInfo.setText(R.string.skeleton_waiting)
                skeletonPreview.attach { skeletonPanel.post(drawLatestSkeleton) }
            }
            return
        }
        skeletonPreview.detach()
        skeletonPanel.removeCallbacks(drawLatestSkeleton)
        skeletonOverlay.clear()
        skeletonInfo.text = ""
    }

    private fun renderSkeleton(snapshot: SkeletonSnapshot) {
        if (!isScreenShown || !isSkeletonOn) return
        skeletonOverlay.setPose(snapshot.frame)
        val person = getString(if (snapshot.isPersonDetected) R.string.skeleton_person_detected else R.string.skeleton_person_none)
        val posture = getString(
            when (snapshot.posture) {
                Posture.STANDING -> R.string.skeleton_posture_standing
                Posture.SITTING -> R.string.skeleton_posture_sitting
                Posture.LYING -> R.string.skeleton_posture_lying
                Posture.UNKNOWN, null -> R.string.skeleton_posture_unknown
            },
        )
        val fps = snapshot.inferenceFps?.let { getString(R.string.skeleton_fps, it) } ?: getString(R.string.skeleton_fps_measuring)
        skeletonInfo.text = listOfNotNull(getString(R.string.skeleton_info, person, fps, posture), sensitivityText()).joinToString("\n")
    }

    /** 받은 설정의 낙상 감지 민감도(#730). `fall.requireLying` 값으로 '시연'만 나눕니다. 설정을 받기 전이면 null */
    private fun sensitivityText(): String? {
        val requireLying = DetectionStatus.appliedRequireLying ?: return null
        val label = getString(if (requireLying) R.string.sensitivity_normal else R.string.sensitivity_demo)
        return getString(R.string.sensitivity_info, label)
    }

    /** 마지막 낙상 확정부터 [FALL_ALERT_SHOW_MS] 안이면 띠를 보이고 스켈레톤 선을 빨강으로, 아니면 숨기고 되돌립니다. 끝나는 때에 다시 불립니다. */
    private fun renderFallAlert() {
        if (isFinishing || isDestroyed) return
        fallAlert.removeCallbacks(renderFallAlertTask)
        val remainingMs = DetectionStatus.lastFallAtUptimeMs?.let { it + FALL_ALERT_SHOW_MS - SystemClock.uptimeMillis() } ?: 0L
        val isOn = remainingMs > 0L
        fallAlert.visibility = if (isOn) View.VISIBLE else View.GONE
        skeletonOverlay.setFallAlert(isOn)
        if (isOn) {
            fallAlert.postDelayed(renderFallAlertTask, remainingMs)
        }
    }

    /** 적용된 설정이 있으면 바로, 없으면 저장한 설정이 있는지 화면 스레드 밖에서 읽어 보인 뒤 표시합니다. */
    private fun renderStatus() {
        if (isFinishing || isDestroyed) return
        if (DetectionStatus.incidentId != null) {
            // 사건 모드 문구가 설정 상태보다 먼저입니다. 자기 집 영상이 나가는 동안은 대상자가 알 수 있어야 합니다(F-DET-07 6번).
            val lines = listOfNotNull(
                getString(R.string.dt040_incident),
                if (DetectionStatus.isVideoStreaming) getString(R.string.dt040_video_streaming) else null,
            )
            statusText.text = lines.joinToString("\n")
            return
        }
        if (DetectionStatus.appliedConfigVersion != null) {
            statusText.setText(R.string.dt040_running)
            return
        }
        val repository = DeviceConfigRepository(this)
        configReader.execute {
            val hasStored = repository.currentOrNull() != null
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (DetectionStatus.incidentId != null) return@runOnUiThread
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
            sensitivityText(),
        ).filterNotNull()
        AlertDialog.Builder(this)
            .setTitle(R.string.menu_title)
            .setMessage(lines.joinToString("\n"))
            .setPositiveButton(R.string.menu_close, null)
            .setNegativeButton(R.string.menu_device_status) { _, _ -> startActivity(Intent(this, DT050DeviceStatusActivity::class.java)) }
            .setNeutralButton(if (isSkeletonOn) R.string.menu_skeleton_off else R.string.menu_skeleton_on) { _, _ -> setSkeletonOn(!isSkeletonOn) }
            .show()
    }

    companion object {
        /** "낙상 감지" 표시를 보이는 시간. 화면 표시용이며 판정·알림에는 쓰지 않습니다. */
        private const val FALL_ALERT_SHOW_MS = 10_000L // 숫자 허용: 낙상 감지 표시 시간(10초), 화면 전용이라 서버 설정이 아님
        /** 재부팅 뒤 수신기가 화면을 띄울 때 씁니다. */
        fun restartIntent(context: Context): Intent =
            Intent(context, DT040RunningActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
}
