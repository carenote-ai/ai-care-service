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
    static final String PARAM_TYPE = "tapType";
    /** 묶음 알림("긴급 사건 n건", #181)을 눌렀다는 표시. 웹 쪽이 사건 화면 대신 긴급 창(`ST-010`)을 엽니다. */
    static final String PARAM_BUNDLE = "tapBundle";
    /**
     * 닫은 뒤 확인 알림. 긴급 채널이지만 답하는 화면(`ST-031`)이 내장본 목록(F-OPS-07)에 없어 원격 화면으로 엽니다(이슈 #136).
     * 원격 화면은 플러그인의 누름 이벤트에서 같은 사건과 알림 종류를 받습니다.
     */
    static final String TYPE_CLOSE_CHECK = "INCIDENT_CLOSE_CHECK";

    /** 알림 종류는 대문자와 밑줄만 받습니다(contracts `NotificationType`). 그 밖이면 쿼리에서 뺍니다. */
    private static final Pattern TYPE = Pattern.compile("^[A-Z_]{1,64}$");
    private static final Pattern UUID = Pattern.compile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");

    private EmbeddedLaunchPolicy() {}

    /**
     * 긴급 채널이고 알림 ID·사건 ID가 UUID이면 내장 화면 주소의 쿼리(`?…`)를, 아니면 null을 돌려줍니다(원격 화면 그대로).
     * 닫은 뒤 확인 알림(`INCIDENT_CLOSE_CHECK`)도 null입니다(원격 화면, #136).
     * UUID와 알림 종류는 주소에 그대로 써도 안전한 글자뿐이라 따로 인코딩하지 않습니다. 대상자 번호와 알림 종류는 형식이 맞지 않으면 뺍니다.
     * 알림 종류는 내장 화면이 도착 확인(`DISPATCH_CHECK`)처럼 답하는 알림을 알아보는 데 씁니다(`readLaunchTap`의 `tapType`).
     */
    static String embeddedQuery(String channel, String type, String notificationId, String incidentId, String recipientId) {
        return embeddedQuery(channel, type, notificationId, incidentId, recipientId, false);
    }

    /** `bundle`이 true면 묶음 알림을 누른 것이라 쿼리에 `tapBundle=1`을 더합니다(#181). */
    static String embeddedQuery(String channel, String type, String notificationId, String incidentId, String recipientId, boolean bundle) {
        if (!CHANNEL_EMERGENCY.equals(channel) || TYPE_CLOSE_CHECK.equals(type) || !isUuid(notificationId) || !isUuid(incidentId)) return null;
        StringBuilder query = new StringBuilder("?")
            .append(PARAM_NOTIFICATION_ID).append('=').append(notificationId)
            .append('&').append(PARAM_INCIDENT_ID).append('=').append(incidentId);
        if (isUuid(recipientId)) query.append('&').append(PARAM_RECIPIENT_ID).append('=').append(recipientId);
        if (type != null && TYPE.matcher(type).matches()) query.append('&').append(PARAM_TYPE).append('=').append(type);
        if (bundle) query.append('&').append(PARAM_BUNDLE).append("=1");
        return query.toString();
    }

    private static boolean isUuid(String value) {
        return value != null && UUID.matcher(value).matches();
    }
}
