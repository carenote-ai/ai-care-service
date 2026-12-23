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
import cloud.carenoteai.detect.service.DemoInput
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
 * 메뉴 항목 "기기 상태"는 `DT-050`(#118)을 엽니다. "데모 모드"는 `DT-090`(#162)을 엽니다. 이 항목은 서버 설정의 "데모 모드 허용"이 켜져 있고
 * `DT-090`이 들어 있는 빌드(debug)에서만 보입니다. 운영(release) 빌드에는 `DT-090`이 없습니다(보안 SR-21).
 * 시연용 영상을 넣는 동안([DemoInput.isActive])에는 "시연 모드"를 크게 보입니다(03 F-DET-08 5번).
 *
 * 숨은 메뉴의 "스켈레톤 보기"(이슈 #661)를 켜면 검은 배경 위에 관절 선과 사람 감지 여부·추론 fps·자세만 그립니다. 카메라 영상은 그리지 않습니다.
 * 켜짐 상태는 이 화면 객체에만 두고 저장하지 않아, 앱을 다시 켜면 꺼진 상태로 시작합니다. 화면이 안 보이면(`onPause`) 감지 서비스에서 값을 받지 않습니다.
 *
 * 스켈레톤 보기에는 지금의 낙상 점수(0~100)도 크게 보입니다. 낙상을 확정한 뒤 "낙상 감지" 띠가 보이는 동안에는 확정한 점수를 그대로 둡니다.
 * 점수 상세([FallDebugText])에는 확정 기준, 최근 가장 높았던 점수의 항목별 점수·잰 값·기준, 지금 보이는 관절과 몸 크기 기준을 보입니다.
 * 넘어진 채 화면을 볼 수 있게 스켈레톤 보기 동안에는 화면이 꺼지지 않습니다.
 *
 * 낙상을 확정하면 화면 위쪽에 빨간 "낙상 감지" 띠를 [FALL_ALERT_SHOW_MS] 동안 보이고, 스켈레톤 보기에서는 그동안 관절 선·점도 빨강으로 바꿉니다.
 * 시간이 지나면 띠를 숨기고 선 색을 되돌립니다. 그 사이 낙상을 또 확정하면 그때부터 다시 셉니다. 평소 감지 중에는 보이지 않습니다.
 *
 * 받은 설정의 낙상 감지 민감도는 `fall.requireLying` 값으로 "시연(앉아도 감지)"·"일반(누움 확인)"만 나눠(#730) 숨은 메뉴와 스켈레톤 보기의 작은 글씨에만 보입니다.
 * 평소 감지 화면에는 보이지 않습니다(대상자에게 필요 없는 정보).
 *
 * 받은 설정의 대상자가 운영 중이 아니면 상태 자리에 "운영 준비 중"과 "낙상 알림이 아직 가지 않습니다"를 보입니다([RunningStatusText], #958).
 * 운영 중이 되면 다음 설정 받기 뒤 "돌봄 진행 중"으로 돌아갑니다.
 *
 * 사건 모드 동안에는 "담당자가 확인하고 있습니다"를, 영상을 보내는 동안에는 "지금 영상을 담당자에게 보내고 있습니다. 저장하지 않습니다"를 함께 보입니다(05장 `DT-040` 4번, 이슈 #122).
 */
class DT040RunningActivity : ComponentActivity() {
    private lateinit var statusText: TextView
    private lateinit var demoModeText: TextView
    private lateinit var skeletonPanel: View
    private lateinit var skeletonOverlay: SkeletonOverlayView
    private lateinit var skeletonInfo: TextView
    private lateinit var skeletonScore: TextView
    private lateinit var skeletonDebug: TextView
    private val debugText by lazy { FallDebugText(this) }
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
        demoModeText = findViewById(R.id.text_demo_mode)
        skeletonPanel = findViewById(R.id.skeleton_panel)
        skeletonOverlay = findViewById(R.id.skeleton_overlay)
        skeletonInfo = findViewById(R.id.text_skeleton_info)
        skeletonScore = findViewById(R.id.text_skeleton_score)
        skeletonDebug = findViewById(R.id.text_skeleton_debug)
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
        DemoInput.onChangedListener = { runOnUiThread(::renderDemoMode) }
        renderStatus()
        renderDemoMode()
        renderFallAlert()
        isScreenShown = true
        updateSkeletonReceiving()
    }

    override fun onPause() {
        super.onPause()
        DetectionStatus.onConfigAppliedListener = null
        DetectionStatus.onIncidentChangedListener = null
        DetectionStatus.onFallDetectedListener = null
        DemoInput.onChangedListener = null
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
        skeletonScore.text = ""
        skeletonDebug.text = ""
    }

    private fun renderSkeleton(snapshot: SkeletonSnapshot) {
        if (!isScreenShown || !isSkeletonOn) return
        // 카메라 좌표는 거울처럼, 시연용 영상 좌표는 원래 방향으로 그립니다.
        skeletonOverlay.isMirrored = !DemoInput.isActive
        skeletonOverlay.footLineY = snapshot.fall?.baseline?.footY?.toFloat()
        skeletonOverlay.setPose(snapshot.frame)
        // 확정하면 후보가 끝나 점수가 곧 0이 되므로, "낙상 감지" 띠가 보이는 동안에는 확정한 점수를 남겨 둡니다.
        val score = DetectionStatus.lastFallScore.takeIf { fallAlert.visibility == View.VISIBLE } ?: snapshot.fall?.score ?: 0.0
        skeletonScore.text = getString(R.string.skeleton_fall_score, score)
        val now = snapshot.fall
        val peak = snapshot.peak
        if (now != null && peak != null) skeletonDebug.text = debugText.render(now, peak)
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

    private fun renderDemoMode() {
        if (isFinishing || isDestroyed) return
        demoModeText.visibility = if (DemoInput.isActive) View.VISIBLE else View.GONE
    }

    /** `DT-090`을 여는 화면 이동. 데모 모드 허용이 꺼졌거나 이 빌드에 `DT-090`이 없으면(release) `null` */
    private fun demoScreenIntent(): Intent? {
        if (!DemoInput.isAllowed) return null
        val intent = Intent().setClassName(this, DEMO_ACTIVITY)
        return intent.takeIf { packageManager.resolveActivity(it, 0) != null }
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
            statusText.setText(RunningStatusText.idle(hasConfig = true, isRecipientActive = DetectionStatus.isRecipientActive))
            return
        }
        val repository = DeviceConfigRepository(this)
        configReader.execute {
            val stored = repository.currentOrNull()
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (DetectionStatus.incidentId != null) return@runOnUiThread
                val hasConfig = stored != null || DetectionStatus.appliedConfigVersion != null
                val isActive = DetectionStatus.isRecipientActive ?: stored?.isRecipientActive
                statusText.setText(RunningStatusText.idle(hasConfig, isActive))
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
        val demo = demoScreenIntent()
        val builder = AlertDialog.Builder(this)
            .setTitle(R.string.menu_title)
            .setMessage(lines.joinToString("\n"))
        // 대화 상자 단추는 세 개까지라, 데모 모드를 열 수 있으면 "닫기" 자리에 둡니다. 바깥을 누르거나 뒤로 가기로 닫힙니다.
        if (demo != null) {
            builder.setPositiveButton(R.string.menu_demo_mode) { _, _ -> startActivity(demo) }
        } else {
            builder.setPositiveButton(R.string.menu_close, null)
        }
        builder
            .setNegativeButton(R.string.menu_device_status) { _, _ -> startActivity(Intent(this, DT050DeviceStatusActivity::class.java)) }
            .setNeutralButton(if (isSkeletonOn) R.string.menu_skeleton_off else R.string.menu_skeleton_on) { _, _ -> setSkeletonOn(!isSkeletonOn) }
            .show()
    }

    companion object {
        /** "낙상 감지" 표시를 보이는 시간. 화면 표시용이며 판정·알림에는 쓰지 않습니다. */
        /** debug 빌드에만 있는 `DT-090`(src/debug). release에는 없어 [demoScreenIntent]가 `null`입니다. */
        private const val DEMO_ACTIVITY = "cloud.carenoteai.detect.pages.DT090DemoActivity"
        private const val FALL_ALERT_SHOW_MS = 10_000L // 숫자 허용: 낙상 감지 표시 시간(10초), 화면 전용이라 서버 설정이 아님
        /** 재부팅 뒤 수신기가 화면을 띄울 때 씁니다. */
        fun restartIntent(context: Context): Intent =
            Intent(context, DT040RunningActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
}
