package cloud.carenoteai.detect.pages

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.widget.TextView
import androidx.activity.ComponentActivity
import cloud.carenoteai.detect.BuildConfig
import cloud.carenoteai.detect.DetectorApplication
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.config.DeviceConfigRepository
import cloud.carenoteai.detect.config.DeviceSettings
import cloud.carenoteai.detect.crash.ErrorRecord
import cloud.carenoteai.detect.crash.ExitHistory
import cloud.carenoteai.detect.crash.ExitRecord
import cloud.carenoteai.detect.service.DetectionService
import cloud.carenoteai.detect.service.DetectionState
import cloud.carenoteai.detect.service.DetectionStatus
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * `DT-050` 기기 상태(05장, `P1`, 이슈 #118 할 일 5번). `DT-040`의 숨은 메뉴에서 들어옵니다.
 * 위치 이름, 서버 연결, WebSocket 연결, 마지막 heartbeat, 실제 추론 fps, 배터리·충전, 온도, 앱 버전, 설정 버전, 못 보낸 기록 수,
 * 서버 시각과의 차이를 보여 주고 "설치 다시 확인"(→ `DT-030`)을 둡니다. `DT-030`은 감지 카메라를 떼므로, 완료하면 `DT-030`이,
 * 뒤로 돌아오면 이 화면이 감지 서비스를 다시 불러 카메라를 엽니다([DetectionService]).
 * 앱 버전이 설정의 최소 지원 버전보다 낮으면 "업데이트 필요"를 표시하고 화면은 막지 않습니다(부록 B 56번).
 * 값은 감지 서비스가 마지막 heartbeat 때 모은 것입니다([DetectionStatus.lastHeartbeat]). 화면이 보이는 동안 heartbeat 주기마다 다시 그립니다.
 * 아래쪽에는 앱이 꺼진 이유([ExitHistory])와 앱이 남긴 오류를 보입니다. 폰을 컴퓨터에 연결하지 않고 원인을 보는 용도입니다.
 */
class DT050DeviceStatusActivity : ComponentActivity() {
    private lateinit var lines: TextView
    private lateinit var errorLines: TextView
    private lateinit var updateNeeded: View
    private val configReader: ExecutorService = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private val refresh = object : Runnable {
        override fun run() {
            loadAndRender()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_dt050)
        fitSystemBars(isDarkBackground = false)
        lines = findViewById(R.id.text_status_lines)
        errorLines = findViewById(R.id.text_error_lines)
        updateNeeded = findViewById(R.id.text_update_needed)
        findViewById<View>(R.id.button_recheck_install).setOnClickListener {
            startActivity(Intent(this, DT030InstallCheckActivity::class.java))
        }
        findViewById<View>(R.id.button_close).setOnClickListener { finish() }
    }

    override fun onResume() {
        super.onResume()
        // "설치 다시 확인"(DT-030)에서 뒤로 돌아오면 DT-030이 뗀 감지 카메라를 서비스가 다시 엽니다. 감지를 시작한 기기에서만 부릅니다.
        if (DetectionState(this).isDetectionStarted) DetectionService.start(this)
        loadAndRender()
    }

    override fun onPause() {
        super.onPause()
        handler.removeCallbacks(refresh)
    }

    override fun onDestroy() {
        super.onDestroy()
        configReader.shutdown()
    }

    /** 저장한 설정은 파일에서 읽으므로 화면 스레드 밖에서 읽고, 그린 뒤 heartbeat 주기 뒤에 다시 그립니다. */
    private fun loadAndRender() {
        val repository = DeviceConfigRepository(this)
        configReader.execute {
            val settings = repository.currentOrNull()
            val errors = errorText(ExitHistory.read(this), DetectorApplication.errorLog(this).read())
            handler.post {
                if (isFinishing || isDestroyed) return@post
                render(settings)
                errorLines.text = errors
                handler.removeCallbacks(refresh)
                settings?.device?.heartbeatIntervalSec?.let { handler.postDelayed(refresh, TimeUnit.SECONDS.toMillis(it.toLong())) }
            }
        }
    }

    private fun render(settings: DeviceSettings?) {
        updateNeeded.visibility = if (DetectionStatus.isAppUpdateNeeded) View.VISIBLE else View.GONE
        val unknown = getString(R.string.dt050_unknown)
        val report = DetectionStatus.lastHeartbeat
        val state = report?.state
        fun connected(isConnected: Boolean) = getString(if (isConnected) R.string.dt050_connected else R.string.dt050_disconnected)
        val heartbeatTime = report?.let {
            getString(R.string.dt050_heartbeat_value, TIME_FORMAT.format(Instant.ofEpochMilli(it.atEpochMs)), connected(it.isSent))
        }
        val offset = DetectionStatus.clockOffsetMs?.let { getString(R.string.dt050_clock_offset_value, it / MILLIS_PER_SECOND) }
        val text = listOf(
            getString(R.string.dt050_location, settings?.let(::locationLabel) ?: unknown),
            getString(R.string.dt050_server, report?.let { connected(it.isSent) } ?: unknown),
            getString(R.string.dt050_websocket, connected(DetectionStatus.isWsConnected)),
            getString(R.string.dt050_last_heartbeat, heartbeatTime ?: unknown),
            getString(
                R.string.dt050_fps,
                state?.let { getString(R.string.dt050_fps_value, it.actualFps) } ?: unknown,
                report?.inferenceFps ?: settings?.device?.inferenceFps ?: 0,
            ),
            if (state != null) {
                getString(R.string.dt050_battery, state.batteryPct, getString(if (state.isCharging) R.string.dt050_charging else R.string.dt050_not_charging))
            } else {
                getString(R.string.dt050_battery_unknown, unknown)
            },
            getString(R.string.dt050_temperature, state?.temperatureC?.let { getString(R.string.dt050_temperature_value, it) } ?: unknown),
            getString(R.string.dt050_app_version, BuildConfig.VERSION_NAME),
            getString(R.string.dt050_config_version, DetectionStatus.appliedConfigVersion ?: settings?.configVersion ?: unknown),
            getString(R.string.dt050_pending, state?.let { getString(R.string.dt050_pending_value, it.pendingEventCount) } ?: unknown),
            getString(R.string.dt050_clock_offset, offset ?: unknown),
        )
        lines.text = text.joinToString("\n")
    }

    /** 앱 종료 이유(Android가 남긴 것)와 앱이 남긴 오류. 종류와 코드 위치뿐이고 이 화면에만 보입니다. */
    private fun errorText(exits: List<ExitRecord>, errors: List<ErrorRecord>): String {
        fun time(epochMs: Long) = DATE_TIME_FORMAT.format(Instant.ofEpochMilli(epochMs))
        val exitText = exits.map { (listOf(getString(R.string.dt050_exit_item, time(it.atEpochMs), getString(it.reasonText), it.status)) + it.lines).joinToString("\n") }
        val errorText = errors.map {
            val kind = getString(if (it.isFatal) R.string.dt050_error_fatal else R.string.dt050_error_blocked)
            (listOf(getString(R.string.dt050_error_item, time(it.atEpochMs), kind, it.place, it.appVersion)) + it.lines).joinToString("\n")
        }
        val none = listOf(getString(R.string.dt050_error_none))
        return (
            listOf(getString(R.string.dt050_exit_title)) + exitText.ifEmpty { none } +
                listOf("\n" + getString(R.string.dt050_error_title)) + errorText.ifEmpty { none }
            ).joinToString("\n")
    }

    /** 설정 응답의 `data.device.label`(위치 이름). 로그에 남기지 않습니다. */
    private fun locationLabel(settings: DeviceSettings): String? =
        JSONObject(settings.text).optJSONObject("data")?.optJSONObject("device")?.optString("label")?.takeIf { it.isNotEmpty() }

    private companion object {
        const val MILLIS_PER_SECOND = 1_000.0 // 숫자 허용: 밀리초 → 초
        val DATE_TIME_FORMAT: DateTimeFormatter = DateTimeFormatter.ofPattern("MM-dd HH:mm:ss").withZone(ZoneId.systemDefault())
        val TIME_FORMAT: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault())
    }
}
