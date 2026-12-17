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
 * FCM 데이터 메시지를 받아 시스템 알림을 직접 띄우는 서비스 (이슈 #125, 명세 03 F-NTF-02, 개발 작업 가이드 "푸시·연결").
 *
 * 푸시는 데이터 메시지만 오므로 앱이 백그라운드이거나 꺼져 있으면 Capacitor 푸시 플러그인은 알림을 띄우지 않습니다.
 * 이 서비스는 플러그인의 `MessagingService`를 이어받아(AndroidManifest에서 플러그인 것은 지우고 이것을 등록) 두 서비스가 같은 메시지를 받는 일이 없게 하고,
 * - 앱이 앞에 있으면: 플러그인에 넘깁니다(`super`). 앱 안의 긴급 창이나 일반 푸시 띠가 보입니다. 시스템 알림은 띄우지 않습니다.
 * - 앱이 앞에 없으면: "긴급"·"일반" 채널로 채널별 고정 문구 알림을 띄웁니다. 같은 알림 ID는 한 번만 띄웁니다.
 *   긴급 알림은 띄우기 전에 사건이 진행 중인지 확인합니다(`IncidentActiveCheck`, #127에서 연결).
 * 토큰이 바뀌면(`onNewToken`) 플러그인이 하던 대로 앱에 알립니다. 메시지 내용과 토큰은 로그에 남기지 않습니다.
 */
public class CareMessagingService extends MessagingService {

    private static final String PREFS = "care_push";
    private static final String KEY_SHOWN = "shown_notification_ids";
    private static final int SHOWN_LIMIT = 200;
    /**
     * 알림은 (태그, 번호)로 구분합니다. 번호를 채널과 관계없이 하나로 두어, 같은 사건의 새 알림이 채널이 달라도 이전 알림을 바꿉니다
     * (명세 F-NTF-02 8번. 예: 사건이 닫히면 일반 채널의 `INCIDENT_CLOSED`가 긴급 알림을 바꿈).
     */
    private static final int NOTIFICATION_ID = 1;
    /** 알림을 눌렀을 때 켜지는 화면에 넘기는 값의 키. 플러그인이 `google.message_id`가 있는 인텐트를 "알림 누름"으로 알려 줍니다. */
    static final String EXTRA_MESSAGE_ID = "google.message_id";

    private static final Object LOCK = new Object();

    /** 띄우기 전 사건 확인. #127이 도착 보고를 연결할 때 바꿉니다. */
    private final IncidentActiveCheck activeCheck = IncidentActiveCheck.NOT_CONNECTED;

    @Override
    public void onMessageReceived(@NonNull RemoteMessage remoteMessage) {
        if (CareAppState.isForeground()) {
            super.onMessageReceived(remoteMessage);
            return;
        }
        try {
            show(remoteMessage.getData());
        } catch (RuntimeException ignored) {
            // 알림을 못 띄워도 서비스가 죽지 않게 합니다. 내용을 로그에 남기지 않습니다.
        }
    }

    private void show(Map<String, String> data) {
        PushDisplayPolicy.Decision decision = PushDisplayPolicy.decide(data);
        if (decision == null) return;
        if (shownIds().contains(decision.notificationId)) return;
        // 사건 확인은 네트워크를 탈 수 있어 잠그지 않은 채 합니다.
        // 일반 알림(닫힌 사건 알림 포함)은 끝난 사건을 알리는 것도 있어 확인하지 않습니다.
        if (decision.isEmergency()) {
            IncidentActiveCheck.Result result = activeCheck.check(decision.notificationId, decision.incidentId, data.get("ackToken"));
            if (!PushDisplayPolicy.shouldShow(result)) return;
        }
        synchronized (LOCK) {
            ShownNotificationIds shown = shownIds();
            if (shown.contains(decision.notificationId)) return;

            NotificationChannels.ensureAll(this);
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;
            manager.notify(decision.tag(), NOTIFICATION_ID, build(decision));

            shown.markIfNew(decision.notificationId);
            prefs().edit().putString(KEY_SHOWN, shown.serialize()).apply();
        }
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private ShownNotificationIds shownIds() {
        synchronized (LOCK) {
            return new ShownNotificationIds(SHOWN_LIMIT, prefs().getString(KEY_SHOWN, ""));
        }
    }

    private Notification build(PushDisplayPolicy.Decision decision) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        // 알림을 누르면 이 값이 앱으로 넘어가 그 알림의 화면(사건은 ST-020·GD-020, 문서 추출은 CW-031·CW-030)을 엽니다.
        // 도착 확인 토큰(ackToken)은 싣지 않습니다.
        open.putExtra(EXTRA_MESSAGE_ID, decision.notificationId);
        open.putExtra("notificationId", decision.notificationId);
        open.putExtra("type", decision.type);
        open.putExtra("channel", decision.channel);
        if (decision.incidentId != null) open.putExtra("incidentId", decision.incidentId);
        if (decision.visitLogId != null) open.putExtra("visitLogId", decision.visitLogId);
        // 대상자 번호(UUID). 이름·전화번호는 싣지 않습니다. API 서버가 꺼졌을 때 저장 목록에서 찾는 키입니다.
        if (decision.recipientId != null) open.putExtra("recipientId", decision.recipientId);
        PendingIntent tap = PendingIntent.getActivity(
            this,
            // 같은 태그는 알림 창에 하나뿐이라 누름 값도 마지막 알림의 것 하나면 됩니다.
            decision.tag().hashCode(),
            open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        NotificationCompat.Builder builder = decision.isEmergency()
            ? new NotificationCompat.Builder(this, NotificationChannels.EMERGENCY_ID)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
            : new NotificationCompat.Builder(this, NotificationChannels.GENERAL_ID).setPriority(NotificationCompat.PRIORITY_DEFAULT);
        return builder
            .setSmallIcon(R.drawable.ic_stat_emergency)
            .setContentTitle(decision.title())
            // 문구가 고정 문구뿐이라 잠금 화면에도 그대로 보입니다(이름·주소 없음).
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .setContentIntent(tap)
            .build();
    }
}
