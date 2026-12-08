package cloud.carenoteai.care;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

/**
 * FCM 데이터 메시지를 받아 긴급 알림을 직접 띄우는 서비스 (이슈 #125, 명세 03 F-NTF-02, 개발 작업 가이드 "푸시·연결").
 *
 * 긴급 푸시는 데이터 메시지만 오므로 앱이 백그라운드이거나 꺼져 있으면 Capacitor 푸시 플러그인은 알림을 띄우지 않습니다.
 * 이 서비스는 플러그인의 `MessagingService`를 이어받아(AndroidManifest에서 플러그인 것은 지우고 이것을 등록) 두 서비스가 같은 메시지를 받는 일이 없게 하고,
 * - 앱이 앞에 있으면: 플러그인에 넘깁니다(`super`). 앱 안의 긴급 창이 소리·진동과 함께 뜹니다. 시스템 알림은 띄우지 않습니다.
 * - 앱이 앞에 없으면: "긴급" 채널로 고정 문구 알림을 띄웁니다. 태그는 사건 ID, 같은 알림 ID는 한 번만 띄웁니다.
 * 토큰이 바뀌면(`onNewToken`) 플러그인이 하던 대로 앱에 알립니다. 메시지 내용과 토큰은 로그에 남기지 않습니다.
 */
public class CareMessagingService extends MessagingService {

    private static final String PREFS = "care_push";
    private static final String KEY_SHOWN = "shown_notification_ids";
    private static final int SHOWN_LIMIT = 200;
    private static final int NOTIFICATION_ID = 1;
    /** 알림을 눌렀을 때 켜지는 화면에 넘기는 값의 키. 플러그인이 `google.message_id`가 있는 인텐트를 "알림 누름"으로 알려 줍니다. */
    static final String EXTRA_MESSAGE_ID = "google.message_id";

    private static final Object LOCK = new Object();

    @Override
    public void onMessageReceived(@NonNull RemoteMessage remoteMessage) {
        if (CareAppState.isForeground()) {
            super.onMessageReceived(remoteMessage);
            return;
        }
        try {
            showEmergency(remoteMessage.getData());
        } catch (RuntimeException ignored) {
            // 알림을 못 띄워도 서비스가 죽지 않게 합니다. 내용을 로그에 남기지 않습니다.
        }
    }

    private void showEmergency(Map<String, String> data) {
        EmergencyPushPolicy.Decision decision = EmergencyPushPolicy.decide(data);
        if (decision == null) return;
        synchronized (LOCK) {
            SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            ShownNotificationIds shown = new ShownNotificationIds(SHOWN_LIMIT, prefs.getString(KEY_SHOWN, ""));
            if (shown.contains(decision.notificationId)) return;

            NotificationChannels.ensureEmergency(this);
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;
            manager.notify(decision.tag(), NOTIFICATION_ID, build(decision));

            shown.markIfNew(decision.notificationId);
            prefs.edit().putString(KEY_SHOWN, shown.serialize()).apply();
        }
    }

    private Notification build(EmergencyPushPolicy.Decision decision) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        // 알림을 누르면 이 값이 앱으로 넘어가 그 사건의 화면(ST-020)을 엽니다. 도착 확인 토큰(ackToken)은 싣지 않습니다.
        open.putExtra(EXTRA_MESSAGE_ID, decision.notificationId);
        open.putExtra("notificationId", decision.notificationId);
        open.putExtra("incidentId", decision.incidentId);
        open.putExtra("type", decision.type);
        open.putExtra("channel", EmergencyPushPolicy.CHANNEL_EMERGENCY);
        PendingIntent tap = PendingIntent.getActivity(
            this,
            decision.tag().hashCode(),
            open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        return new NotificationCompat.Builder(this, NotificationChannels.EMERGENCY_ID)
            .setSmallIcon(R.drawable.ic_stat_emergency)
            .setContentTitle(decision.title())
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setAutoCancel(true)
            .setContentIntent(tap)
            .build();
    }
}
