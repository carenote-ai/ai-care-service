package cloud.carenoteai.detect.pages

import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.demo.DemoVideoPlayer
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.service.DemoInput
import java.util.Locale

/**
 * `DT-090` 데모 모드(05장, 03 F-DET-08, 이슈 #162). debug 빌드에만 있습니다(src/debug). 운영(release) 빌드에는 이 화면이 없습니다(보안 SR-21).
 * `DT-040` 숨은 메뉴에서, 서버 설정의 "데모 모드 허용"이 켜진 기기만 들어옵니다. 들어온 뒤 허용이 꺼지면 데모를 멈추고 이 화면을 닫습니다.
 *
 * 영상 파일 선택, "시작"·"중지", 진행 표시, 현재 판정 상태(자세, 의심 점수), "이 모드에서 생긴 사건은 테스트로 표시됩니다" 안내를 둡니다.
 * 의심 점수는 판정기가 낙상을 확정할 때 계산하므로, 데모 중 마지막으로 확정한 낙상의 점수를 보입니다(확정 전에는 "-").
 * 테스트 표시는 서버가 붙입니다. 이 화면은 테스트 값을 보내지 않습니다.
 */
class DT090DemoActivity : ComponentActivity() {
    private lateinit var fileText: TextView
    private lateinit var startButton: Button
    private lateinit var stopButton: Button
    private lateinit var progressBar: ProgressBar
    private lateinit var progressText: TextView
    private lateinit var stateText: TextView
    private lateinit var messageText: TextView
    private var picked: Uri? = null

    private val pickVideo = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            picked = uri
            render()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_dt090)
        fitSystemBars(isDarkBackground = false)
        fileText = findViewById(R.id.text_demo_file)
        startButton = findViewById(R.id.button_demo_start)
        stopButton = findViewById(R.id.button_demo_stop)
        progressBar = findViewById(R.id.progress_demo)
        progressText = findViewById(R.id.text_demo_progress)
        stateText = findViewById(R.id.text_demo_state)
        messageText = findViewById(R.id.text_demo_message)
        findViewById<View>(R.id.button_demo_pick).setOnClickListener { pickVideo.launch(arrayOf(VIDEO_MIME)) }
        startButton.setOnClickListener { startDemo() }
        stopButton.setOnClickListener {
            DemoVideoPlayer.stop()
            render()
        }
        findViewById<View>(R.id.button_demo_close).setOnClickListener { finish() }
    }

    override fun onResume() {
        super.onResume()
        if (!DemoInput.isAllowed) {
            finish()
            return
        }
        DemoInput.onChangedListener = { runOnUiThread(::onDemoChanged) }
        DemoVideoPlayer.onProgressListener = { runOnUiThread(::render) }
        render()
    }

    override fun onPause() {
        super.onPause()
        DemoInput.onChangedListener = null
        DemoVideoPlayer.onProgressListener = null
    }

    private fun startDemo() {
        val uri = picked ?: return
        if (!DemoVideoPlayer.start(this, uri)) {
            messageText.setText(if (DemoInput.isAllowed) R.string.dt090_not_running else R.string.dt090_not_allowed)
            messageText.visibility = View.VISIBLE
            return
        }
        messageText.visibility = View.GONE
        render()
    }

    private fun onDemoChanged() {
        if (!DemoInput.isAllowed) {
            // 관리자가 허용을 끄면 데모를 멈추고 화면을 닫습니다(F-DET-08).
            finish()
            return
        }
        render()
    }

    private fun render() {
        if (isFinishing || isDestroyed) return
        val isPlaying = DemoInput.isActive && DemoVideoPlayer.isPlaying
        fileText.text = getString(if (picked != null) R.string.dt090_file_picked else R.string.dt090_file_none)
        startButton.isEnabled = picked != null && !isPlaying
        stopButton.isEnabled = isPlaying
        val progress = DemoVideoPlayer.progress
        if (progress != null && progress.durationMs > 0) {
            progressBar.max = progress.durationMs.toInt()
            progressBar.progress = progress.positionMs.coerceAtMost(progress.durationMs).toInt()
            progressText.text = getString(R.string.dt090_progress, seconds(progress.positionMs), seconds(progress.durationMs))
        } else {
            progressBar.progress = 0
            progressText.text = ""
        }
        val posture = getString(
            when (DemoInput.lastPosture) {
                Posture.STANDING -> R.string.skeleton_posture_standing
                Posture.SITTING -> R.string.skeleton_posture_sitting
                Posture.LYING -> R.string.skeleton_posture_lying
                Posture.UNKNOWN, null -> R.string.skeleton_posture_unknown
            },
        )
        val score = DemoInput.lastFallScore?.let { String.format(Locale.ROOT, "%.2f", it) } ?: getString(R.string.dt090_no_value)
        stateText.text = getString(
            R.string.dt090_state,
            getString(if (isPlaying) R.string.dt090_playing else R.string.dt090_idle),
            posture,
            score,
        )
        val end = DemoVideoPlayer.lastEnd
        if (!isPlaying && end != null) {
            messageText.setText(
                when (end) {
                    DemoVideoPlayer.EndReason.FINISHED -> R.string.dt090_end_finished
                    DemoVideoPlayer.EndReason.STOPPED -> R.string.dt090_end_stopped
                    DemoVideoPlayer.EndReason.NOT_ALLOWED -> R.string.dt090_not_allowed
                    DemoVideoPlayer.EndReason.READ_FAILED -> R.string.dt090_end_read_failed
                },
            )
            messageText.visibility = View.VISIBLE
        }
    }

    private fun seconds(ms: Long): Long = ms / MS_PER_SECOND

    companion object {
        private const val VIDEO_MIME = "video/*"
        private const val MS_PER_SECOND = 1_000L // 숫자 허용: 단위 변환
    }
}
