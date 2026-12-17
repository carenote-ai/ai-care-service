package cloud.carenoteai.care;

import java.util.regex.Pattern;

/**
 * 긴급 알림을 눌러 들어오면 원격 화면이 아니라 APK에 넣은 화면(내장본)으로 엽니다(이슈 #124, 명세 F-OPS-07 "앱 안의 긴급 화면").
 * 서버를 먼저 쓰고 실패하면 내장본을 쓰는 방식은 쓰지 않으므로, 긴급 알림 누름이면 FE 서버가 살아 있어도 내장본으로 엽니다.
 * 이 클래스는 알림 누름 값에서 내장 화면을 열 주소의 쿼리를 만듭니다. 안드로이드 클래스를 쓰지 않아 단위 시험이 됩니다.
 */
final class EmbeddedLaunchPolicy {

    static final String CHANNEL_EMERGENCY = "EMERGENCY";
    /** 이 쿼리 키를 웹 쪽(`src/push/nativePush.ts`의 `readLaunchTap`)이 읽어 알림 누름으로 처리합니다. */
    static final String PARAM_NOTIFICATION_ID = "tapNotificationId";
    static final String PARAM_INCIDENT_ID = "tapIncidentId";
    static final String PARAM_RECIPIENT_ID = "tapRecipientId";

    private static final Pattern UUID = Pattern.compile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");

    private EmbeddedLaunchPolicy() {}

    /**
     * 긴급 채널이고 알림 ID·사건 ID가 UUID이면 내장 화면 주소의 쿼리(`?…`)를, 아니면 null을 돌려줍니다(원격 화면 그대로).
     * UUID는 주소에 그대로 써도 안전한 글자뿐이라 따로 인코딩하지 않습니다. 대상자 번호는 UUID가 아니면 뺍니다.
     */
    static String embeddedQuery(String channel, String notificationId, String incidentId, String recipientId) {
        if (!CHANNEL_EMERGENCY.equals(channel) || !isUuid(notificationId) || !isUuid(incidentId)) return null;
        StringBuilder query = new StringBuilder("?")
            .append(PARAM_NOTIFICATION_ID).append('=').append(notificationId)
            .append('&').append(PARAM_INCIDENT_ID).append('=').append(incidentId);
        if (isUuid(recipientId)) query.append('&').append(PARAM_RECIPIENT_ID).append('=').append(recipientId);
        return query.toString();
    }

    private static boolean isUuid(String value) {
        return value != null && UUID.matcher(value).matches();
    }
}
