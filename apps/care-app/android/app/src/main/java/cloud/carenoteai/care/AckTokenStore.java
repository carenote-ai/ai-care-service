package cloud.carenoteai.care;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

/**
 * 긴급 알림의 확인 토큰(`ackToken`)을 알림 ID별로 잠시 들고 있습니다(이슈 #127, 명세 02 F-AUTH-04 6번, 05장 `CM-010` 7번).
 * 로그인 전 긴급 띠는 알림을 누른 뒤 열린 내장 화면이 이 토큰으로 가린 이름과 사건 시각을 받습니다. 토큰은 알림을 누르는 인텐트와 주소에 싣지 않으므로
 * (원격 화면의 푸시 플러그인이 인텐트 값을 모두 웹에 넘기고, 주소는 기록에 남을 수 있음) 이곳에 두고 `CareEmergencyBandPlugin`으로 꺼냅니다.
 *
 * - 저장은 갱신 토큰과 같은 Android Keystore 암호화(AES-256-GCM) SharedPreferences이고 파일은 따로 둡니다. 앱 데이터 백업에는 들어가지 않습니다.
 * - 최근 `LIMIT`개만 남기고 오래된 것부터 지웁니다. 토큰은 사건이 진행 중인 동안만 서버가 받아 주므로 오래 둘 이유가 없습니다.
 * - 토큰을 로그에 남기지 않습니다. 저장소를 열지 못하면 저장하지 않고(띠가 안 보일 뿐) 알림은 그대로 띄웁니다.
 * 토큰을 기기에 남기는 것은 명세가 정하지 않았습니다(긴급 띠는 보안 확인 전). PR 본문에 남깁니다.
 */
final class AckTokenStore {

    private static final String FILE = "care_ack_tokens";
    private static final String KEY_ORDER = "__order";
    /** 들고 있을 알림 수. 같은 때 진행 중인 긴급 사건이 이보다 많을 일은 없다고 봅니다(임시 값, PR 본문). */
    static final int LIMIT = 20;

    private static final Object LOCK = new Object();
    private static SharedPreferences preferences;

    private AckTokenStore() {}

    private static SharedPreferences preferences(Context context) throws Exception {
        if (preferences == null) {
            Context app = context.getApplicationContext();
            MasterKey key = new MasterKey.Builder(app).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build();
            preferences = EncryptedSharedPreferences.create(
                app,
                FILE,
                key,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            );
        }
        return preferences;
    }

    static void put(Context context, String notificationId, String ackToken) {
        if (notificationId == null || notificationId.isEmpty() || notificationId.equals(KEY_ORDER) || ackToken == null || ackToken.isEmpty()) return;
        synchronized (LOCK) {
            try {
                SharedPreferences prefs = preferences(context);
                ShownNotificationIds order = new ShownNotificationIds(Integer.MAX_VALUE, prefs.getString(KEY_ORDER, ""));
                order.markIfNew(notificationId);
                SharedPreferences.Editor editor = prefs.edit().putString(notificationId, ackToken);
                for (String dropped : order.trimTo(LIMIT)) editor.remove(dropped);
                editor.putString(KEY_ORDER, order.serialize()).apply();
            } catch (Exception ignored) {
                // 저장하지 못해도 알림은 띄웁니다. 토큰을 로그에 쓰지 않습니다.
            }
        }
    }

    /** 없거나 읽지 못하면 null입니다. */
    static String get(Context context, String notificationId) {
        if (notificationId == null || notificationId.isEmpty() || notificationId.equals(KEY_ORDER)) return null;
        synchronized (LOCK) {
            try {
                return preferences(context).getString(notificationId, null);
            } catch (Exception e) {
                return null;
            }
        }
    }
}
