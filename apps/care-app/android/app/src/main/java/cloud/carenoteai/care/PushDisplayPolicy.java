package cloud.carenoteai.care;

import java.util.Map;

/**
 * FCM 데이터 메시지에서 "시스템 알림을 띄울지, 어느 채널에 무엇으로 띄울지"를 정하는 규칙 (이슈 #125, 명세 03 F-NTF-02, 06장 6).
 * 안드로이드 API에 기대지 않는 순수 코드라 JUnit으로 확인합니다.
 *
 * 알림 문구는 채널별 고정 문구뿐입니다. 데이터에 이름·주소·title·body가 실려 와도 읽지 않습니다.
 * - "긴급"(`EMERGENCY`): 사건 알림만. 알림 ID와 사건 ID가 있어야 띄우고, 태그는 사건 ID입니다.
 * - "일반"(`GENERAL`): 알림 ID가 있어야 띄웁니다. 태그는 사건 ID가 있으면 사건 ID, 없으면 알림 ID입니다.
 */
final class PushDisplayPolicy {

    static final String CHANNEL_EMERGENCY = "EMERGENCY";
    static final String CHANNEL_GENERAL = "GENERAL";
    /** 긴급 시스템 알림(잠금 화면 포함)에 보이는 유일한 문구. 이름·주소를 넣지 않습니다. */
    static final String TITLE_EMERGENCY = "긴급 알림 · 확인이 필요합니다";
    /** 일반 시스템 알림에 보이는 유일한 문구. 종류별 문구와 이름은 앱 안에서 보여 줍니다(#128). */
    static final String TITLE_GENERAL = "새 알림이 있습니다";

    private PushDisplayPolicy() {}

    /** 띄우기로 한 알림. */
    static final class Decision {

        final String channel;
        final String notificationId;
        /** 사건 알림이 아니면 null입니다. */
        final String incidentId;
        final String type;
        /** 문서·안부확인 알림을 눌렀을 때 열 기록. 없으면 null입니다(`DOCUMENT_EXTRACTED`는 추출에 실패하면 없음). */
        final String visitLogId;
        /**
         * 긴급 알림이 가리키는 대상자 번호(UUID, 이름 아님). API 서버가 꺼졌을 때 폰에 저장한 목록에서 누구인지 찾는 데 씁니다(F-OPS-07). 없으면 null입니다.
         */
        final String recipientId;

        Decision(String channel, String notificationId, String incidentId, String type, String visitLogId, String recipientId) {
            this.channel = channel;
            this.notificationId = notificationId;
            this.incidentId = incidentId;
            this.type = type;
            this.visitLogId = visitLogId;
            this.recipientId = recipientId;
        }

        boolean isEmergency() {
            return CHANNEL_EMERGENCY.equals(channel);
        }

        /** 같은 태그의 새 알림이 이전 알림을 바꿉니다. 같은 사건의 알림은 하나로 보입니다. */
        String tag() {
            return incidentId != null ? incidentId : notificationId;
        }

        String title() {
            return isEmergency() ? TITLE_EMERGENCY : TITLE_GENERAL;
        }
    }

    /** 띄우지 않을 메시지(모르는 채널, 알림 ID가 없음, 긴급인데 사건 ID가 없음)면 null입니다. */
    static Decision decide(Map<String, String> data) {
        if (data == null) return null;
        String channel = data.get("channel");
        boolean emergency = CHANNEL_EMERGENCY.equals(channel);
        if (!emergency && !CHANNEL_GENERAL.equals(channel)) return null;
        String notificationId = clean(data.get("notificationId"));
        String incidentId = clean(data.get("incidentId"));
        if (notificationId == null) return null;
        if (emergency && incidentId == null) return null;
        String type = clean(data.get("type"));
        return new Decision(channel, notificationId, incidentId, type == null ? "" : type, clean(data.get("visitLogId")), clean(data.get("recipientId")));
    }

    /**
     * 띄우기 전 사건 확인(명세 F-NTF-02 9번)의 결과로 띄울지 정합니다. 끝났다고 확인된 사건만 띄우지 않습니다.
     * 확인하지 못했으면(네트워크 오류, 아직 연결 안 됨) 띄웁니다. 알림을 놓치는 것보다 끝난 사건의 알림이 한 번 뜨는 편이 안전합니다.
     */
    static boolean shouldShow(IncidentActiveCheck.Result result) {
        return result != IncidentActiveCheck.Result.ENDED;
    }

    private static String clean(String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}
