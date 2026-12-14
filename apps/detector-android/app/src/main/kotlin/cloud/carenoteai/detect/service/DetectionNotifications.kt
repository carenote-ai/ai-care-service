package cloud.carenoteai.detect.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.pages.DT040RunningActivity

/** 상태 표시줄의 "돌봄 진행 중" 고정 알림과, 감지를 다시 켜야 할 때의 알림 */
object DetectionNotifications {
    const val RUNNING_NOTIFICATION_ID = 1
    private const val RESTART_NOTIFICATION_ID = RUNNING_NOTIFICATION_ID + 1
    private const val CHANNEL_RUNNING = "detection_running"
    private const val CHANNEL_RESTART = "detection_restart"

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_RUNNING, context.getString(R.string.channel_running_name), NotificationManager.IMPORTANCE_LOW),
        )
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_RESTART, context.getString(R.string.channel_restart_name), NotificationManager.IMPORTANCE_HIGH),
        )
    }

    fun running(context: Context): Notification {
        ensureChannels(context)
        return NotificationCompat.Builder(context, CHANNEL_RUNNING)
            .setSmallIcon(R.drawable.ic_stat_care)
            .setContentTitle(context.getString(R.string.notification_running_title))
            .setContentText(context.getString(R.string.notification_running_text))
            .setOngoing(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(openRunningScreen(context))
            .build()
    }

    /** 감지 서비스를 시작하지 못했을 때. 누르면 감지 화면이 열리고 그 화면이 서비스를 다시 시작합니다. */
    fun showRestartNeeded(context: Context) {
        ensureChannels(context)
        val notification = NotificationCompat.Builder(context, CHANNEL_RESTART)
            .setSmallIcon(R.drawable.ic_stat_care)
            .setContentTitle(context.getString(R.string.notification_restart_title))
            .setContentText(context.getString(R.string.notification_restart_text))
            .setOngoing(true)
            .setContentIntent(openRunningScreen(context))
            .build()
        val manager = NotificationManagerCompat.from(context)
        if (manager.areNotificationsEnabled()) {
            manager.notify(RESTART_NOTIFICATION_ID, notification)
        }
    }

    fun clearRestartNeeded(context: Context) {
        NotificationManagerCompat.from(context).cancel(RESTART_NOTIFICATION_ID)
    }

    private fun openRunningScreen(context: Context): PendingIntent = PendingIntent.getActivity(
        context,
        0,
        Intent(context, DT040RunningActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
}
