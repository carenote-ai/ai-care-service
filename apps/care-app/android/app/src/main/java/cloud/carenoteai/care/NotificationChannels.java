package cloud.carenoteai.care;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;

/**
 * Android 알림 채널 (이슈 #125, 명세 03 F-NTF-02). 앱을 열 때와 푸시를 받을 때 만듭니다(이미 있으면 그대로 둡니다).
 * "긴급"은 높은 중요도(상단 팝업), 소리·진동입니다. "일반" 채널은 중간발표 뒤입니다.
 */
final class NotificationChannels {

    /** 채널 ID. `NotificationChannel` enum의 `EMERGENCY`를 소문자로 옮긴 값입니다. */
    static final String EMERGENCY_ID = "emergency";

    private NotificationChannels() {}

    static void ensureEmergency(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null || manager.getNotificationChannel(EMERGENCY_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(EMERGENCY_ID, "긴급", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("낙상 같은 긴급 상황을 알립니다.");
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[] { 0, 500, 250, 500, 250, 500 });
        Uri sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        AudioAttributes attributes = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
        channel.setSound(sound, attributes);
        channel.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
        channel.setShowBadge(true);
        manager.createNotificationChannel(channel);
    }
}
