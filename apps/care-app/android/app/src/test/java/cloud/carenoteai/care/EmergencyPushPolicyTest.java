package cloud.carenoteai.care;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.HashMap;
import java.util.Map;
import org.junit.Test;

/** 이슈 #125: 시스템 알림 문구는 고정 문구뿐이고, 같은 사건은 같은 태그, 같은 알림 ID는 한 번만. */
public class EmergencyPushPolicyTest {

    private static Map<String, String> data(String... pairs) {
        Map<String, String> map = new HashMap<>();
        for (int i = 0; i < pairs.length; i += 2) map.put(pairs[i], pairs[i + 1]);
        return map;
    }

    @Test
    public void 긴급_채널_사건_알림은_사건_ID를_태그로_띄운다() {
        EmergencyPushPolicy.Decision d = EmergencyPushPolicy.decide(
            data("channel", "EMERGENCY", "notificationId", "n-1", "incidentId", "i-1", "type", "INCIDENT_FIRST")
        );
        assertNotNull(d);
        assertEquals("i-1", d.tag());
        assertEquals("n-1", d.notificationId);
        assertEquals("INCIDENT_FIRST", d.type);
    }

    @Test
    public void 문구는_데이터에_무엇이_실려_와도_고정_문구뿐이다() {
        EmergencyPushPolicy.Decision d = EmergencyPushPolicy.decide(
            data(
                "channel", "EMERGENCY", "notificationId", "n-1", "incidentId", "i-1",
                "title", "김순자님 낙상", "body", "서울시 종로구 ○○동", "name", "김순자", "address", "서울시", "ackToken", "secret"
            )
        );
        assertNotNull(d);
        assertEquals("긴급 알림 · 확인이 필요합니다", d.title());
        assertEquals(EmergencyPushPolicy.TITLE, d.title());
        assertFalse(d.title().contains("김순자"));
        assertFalse(d.title().contains("서울"));
    }

    @Test
    public void 긴급이_아니거나_ID가_없으면_띄우지_않는다() {
        assertNull(EmergencyPushPolicy.decide(null));
        assertNull(EmergencyPushPolicy.decide(data("channel", "GENERAL", "notificationId", "n-1", "incidentId", "i-1")));
        assertNull(EmergencyPushPolicy.decide(data("notificationId", "n-1", "incidentId", "i-1")));
        assertNull(EmergencyPushPolicy.decide(data("channel", "EMERGENCY", "incidentId", "i-1")));
        assertNull(EmergencyPushPolicy.decide(data("channel", "EMERGENCY", "notificationId", "n-1")));
        assertNull(EmergencyPushPolicy.decide(data("channel", "EMERGENCY", "notificationId", " ", "incidentId", "i-1")));
    }

    @Test
    public void 같은_알림_ID는_한_번만_띄우고_오래된_ID부터_잊는다() {
        ShownNotificationIds shown = new ShownNotificationIds(3, "");
        assertTrue(shown.markIfNew("a"));
        assertFalse(shown.markIfNew("a"));
        shown.markIfNew("b");
        shown.markIfNew("c");
        shown.markIfNew("d");
        assertFalse(shown.contains("a"));
        assertTrue(shown.contains("d"));
    }

    @Test
    public void 저장한_알림_ID를_다시_읽으면_이어서_기억한다() {
        ShownNotificationIds first = new ShownNotificationIds(10, "");
        first.markIfNew("a");
        first.markIfNew("b");
        ShownNotificationIds second = new ShownNotificationIds(10, first.serialize());
        assertTrue(second.contains("a"));
        assertFalse(second.markIfNew("b"));
        assertTrue(second.markIfNew("c"));
    }
}
