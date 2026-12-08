package cloud.carenoteai.care;

import java.util.Map;

/**
 * FCM 데이터 메시지에서 "시스템 알림을 띄울지, 무엇으로 띄울지"를 정하는 규칙 (이슈 #125, 명세 03 F-NTF-02, 06장 6).
 * 안드로이드 API에 기대지 않는 순수 코드라 JUnit으로 확인합니다.
 *
 * 알림 문구는 아래의 고정 문구뿐입니다. 데이터에 이름·주소·title·body가 실려 와도 읽지 않습니다.
 * 중간발표 범위에서는 "긴급"(`EMERGENCY`) 채널의 사건 알림만 띄웁니다. "일반" 채널은 중간발표 뒤입니다.
 */
final class EmergencyPushPolicy {

    static final String CHANNEL_EMERGENCY = "EMERGENCY";
    /** 시스템 알림(잠금 화면 포함)에 보이는 유일한 문구. 이름·주소를 넣지 않습니다. */
    static final String TITLE = "긴급 알림 · 확인이 필요합니다";

    private EmergencyPushPolicy() {}

    /** 띄우기로 한 알림. 태그는 사건 ID라 같은 사건의 새 알림이 이전 알림을 바꿉니다. */
    static final class Decision {

        final String notificationId;
        final String incidentId;
        final String type;

        Decision(String notificationId, String incidentId, String type) {
            this.notificationId = notificationId;
            this.incidentId = incidentId;
            this.type = type;
        }

        String tag() {
            return incidentId;
        }

        String title() {
            return TITLE;
        }
    }

    /** 띄우지 않을 메시지(다른 채널, 알림 ID나 사건 ID가 없음)면 null입니다. */
    static Decision decide(Map<String, String> data) {
        if (data == null) return null;
        if (!CHANNEL_EMERGENCY.equals(data.get("channel"))) return null;
        String notificationId = clean(data.get("notificationId"));
        String incidentId = clean(data.get("incidentId"));
        if (notificationId == null || incidentId == null) return null;
        String type = clean(data.get("type"));
        return new Decision(notificationId, incidentId, type == null ? "" : type);
    }

    private static String clean(String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}
