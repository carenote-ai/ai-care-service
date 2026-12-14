package cloud.carenoteai.detect.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Settings
import cloud.carenoteai.detect.pages.DT040RunningActivity

/** 재부팅과 앱 업데이트 뒤 사람 손 없이 감지를 다시 켭니다(F-DEV-07). 방법은 [RestartPolicy]를 봅니다. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) {
            return
        }
        val action = RestartPolicy.afterBoot(
            isDetectionStarted = DetectionState(context).isDetectionStarted,
            canDrawOverlays = Settings.canDrawOverlays(context),
        )
        when (action) {
            RestartPolicy.Action.NONE -> Unit
            RestartPolicy.Action.OPEN_RUNNING_SCREEN -> try {
                context.startActivity(DT040RunningActivity.restartIntent(context))
            } catch (e: RuntimeException) {
                DetectionNotifications.showRestartNeeded(context)
            }
            RestartPolicy.Action.NOTIFY_TO_RESTART -> DetectionNotifications.showRestartNeeded(context)
        }
    }
}
