package cloud.carenoteai.detect

import android.app.Application
import android.content.Context
import cloud.carenoteai.detect.crash.ErrorLog
import java.io.File

/** 앱이 오류로 종료되기 직전에 오류 종류와 코드 위치를 폰에 남깁니다([ErrorLog]). 종료 처리는 Android에 그대로 맡깁니다. */
class DetectorApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            errorLog(this).add(error, thread.name, isFatal = true)
            previous?.uncaughtException(thread, error)
        }
    }

    companion object {
        @Volatile
        private var log: ErrorLog? = null

        fun errorLog(context: Context): ErrorLog = log ?: synchronized(this) {
            log ?: ErrorLog(File(context.noBackupFilesDir, "error_log.json"), BuildConfig.VERSION_NAME, System::currentTimeMillis).also { log = it }
        }
    }
}
