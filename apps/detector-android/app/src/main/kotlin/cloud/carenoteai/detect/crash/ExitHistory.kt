package cloud.carenoteai.detect.crash

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import androidx.annotation.RequiresApi
import cloud.carenoteai.detect.R

/** Android가 남긴 앱 종료 하나. [reasonText]는 한국어 이유의 문자열 자원입니다. */
data class ExitRecord(val atEpochMs: Long, val reasonText: Int, val status: Int, val lines: List<String>)

/**
 * Android가 기록한 앱 종료 이유(API 30+). 앱이 스스로 남기지 못하는 종료(네이티브 오류, 메모리 부족, 응답 없음)도 보입니다.
 * 사용자가 끄거나 업데이트로 꺼진 것은 뺍니다. 파일을 읽으므로 화면 스레드 밖에서 부릅니다.
 */
object ExitHistory {
    private const val MAX_READ = 16 // 숫자 허용: 읽어 볼 종료 기록 수(설정값 아님)
    private const val MAX_SHOWN = 5 // 숫자 허용: 화면에 보일 기록 수(설정값 아님)

    fun read(context: Context): List<ExitRecord> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) readFromSystem(context) else emptyList()

    @RequiresApi(Build.VERSION_CODES.R)
    private fun readFromSystem(context: Context): List<ExitRecord> = try {
        context.getSystemService(ActivityManager::class.java)
            .getHistoricalProcessExitReasons(context.packageName, 0, MAX_READ)
            .mapNotNull { info -> reasonTextOf(info.reason)?.let { ExitRecord(info.timestamp, it, info.status, nativeLines(info)) } }
            .take(MAX_SHOWN)
    } catch (_: RuntimeException) {
        emptyList()
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private fun nativeLines(info: ApplicationExitInfo): List<String> {
        if (info.reason != ApplicationExitInfo.REASON_CRASH_NATIVE) return emptyList()
        return try {
            info.traceInputStream?.use(NativeCrash::linesOf).orEmpty()
        } catch (_: java.io.IOException) {
            emptyList()
        }
    }

    /** 사용자가 끔, 업데이트, 권한 바꿈처럼 오류가 아닌 종료는 `null` */
    @RequiresApi(Build.VERSION_CODES.R)
    private fun reasonTextOf(reason: Int): Int? = when (reason) {
        ApplicationExitInfo.REASON_CRASH -> R.string.exit_crash
        ApplicationExitInfo.REASON_CRASH_NATIVE -> R.string.exit_crash_native
        ApplicationExitInfo.REASON_ANR -> R.string.exit_anr
        ApplicationExitInfo.REASON_LOW_MEMORY -> R.string.exit_low_memory
        ApplicationExitInfo.REASON_SIGNALED -> R.string.exit_signaled
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> R.string.exit_excessive_resource
        ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> R.string.exit_initialization
        else -> null
    }
}
