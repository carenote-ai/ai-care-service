package cloud.carenoteai.care;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.HashMap;
import java.util.Map;
import org.junit.Test;

/** 이슈 #125: 시스템 알림 문구는 채널별 고정 문구뿐이고, 같은 사건은 같은 태그, 같은 알림 ID는 한 번만. */
public class PushDisplayPolicyTest {

    private static Map<String, String> data(String... pairs) {
        Map<String, String> map = new HashMap<>();
        for (int i = 0; i < pairs.length; i += 2) map.put(pairs[i], pairs[i + 1]);
        return map;
    }

    @Test
    public void 긴급_채널_사건_알림은_사건_ID를_태그로_띄운다() {
        PushDisplayPolicy.Decision d = PushDisplayPolicy.decide(
            data("channel", "EMERGENCY", "notificationId", "n-1", "incidentId", "i-1", "type", "INCIDENT_STEP")
        );
        assertNotNull(d);
        assertTrue(d.isEmergency());
        assertEquals("i-1", d.tag());
        assertEquals("n-1", d.notificationId);
        assertEquals("INCIDENT_STEP", d.type);
    }

    @Test
    public void 문구는_데이터에_무엇이_실려_와도_채널별_고정_문구뿐이다() {
        String[] leak = { "title", "김순자님 낙상", "body", "서울시 종로구 ○○동", "name", "김순자", "address", "서울시", "ackToken", "secret" };
        String[] emergency = { "channel", "EMERGENCY", "notificationId", "n-1", "incidentId", "i-1" };
        String[] general = { "channel", "GENERAL", "notificationId", "n-2", "type", "DOCUMENT_EXTRACTED" };
        PushDisplayPolicy.Decision e = PushDisplayPolicy.decide(data(concat(emergency, leak)));
        PushDisplayPolicy.Decision g = PushDisplayPolicy.decide(data(concat(general, leak)));
        assertEquals("긴급 알림 · 확인이 필요합니다", e.title());
        assertEquals("새 알림이 있습니다", g.title());
        for (PushDisplayPolicy.Decision d : new PushDisplayPolicy.Decision[] { e, g }) {
            assertFalse(d.title().contains("김순자"));
            assertFalse(d.title().contains("서울"));
        }
    }

    @Test
    public void 일반_채널_문서_알림은_기록_ID를_넘기고_알림_ID를_태그로_띄운다() {
        PushDisplayPolicy.Decision d = PushDisplayPolicy.decide(
            data("channel", "GENERAL", "notificationId", "n-2", "type", "DOCUMENT_EXTRACTED", "visitLogId", "v-1")
        );
        assertNotNull(d);
        assertFalse(d.isEmergency());
        assertEquals("n-2", d.tag());
        assertEquals("DOCUMENT_EXTRACTED", d.type);
        assertEquals("v-1", d.visitLogId);
        assertNull(d.incidentId);
    }

    @Test
    public void 추출에_실패한_문서_알림은_기록_ID_없이_띄운다() {
        PushDisplayPolicy.Decision d = PushDisplayPolicy.decide(
            data("channel", "GENERAL", "notificationId", "n-2", "type", "DOCUMENT_EXTRACTED", "visitLogId", " ")
        );
        assertNotNull(d);
        assertNull(d.visitLogId);
    }

    @Test
    public void 일반_채널_사건_알림은_사건_ID를_태그로_띄운다() {
        PushDisplayPolicy.Decision d = PushDisplayPolicy.decide(
            data("channel", "GENERAL", "notificationId", "n-3", "incidentId", "i-1", "type", "INCIDENT_CLOSED")
        );
        assertNotNull(d);
        assertEquals("i-1", d.tag());
    }

    @Test
    public void 모르는_채널이거나_ID가_없으면_띄우지_않는다() {
        assertNull(PushDisplayPolicy.decide(null));
        assertNull(PushDisplayPolicy.decide(data("notificationId", "n-1", "incidentId", "i-1")));
        assertNull(PushDisplayPolicy.decide(data("channel", "OTHER", "notificationId", "n-1", "incidentId", "i-1")));
        assertNull(PushDisplayPolicy.decide(data("channel", "EMERGENCY", "incidentId", "i-1")));
        assertNull(PushDisplayPolicy.decide(data("channel", "EMERGENCY", "notificationId", "n-1")));
        assertNull(PushDisplayPolicy.decide(data("channel", "EMERGENCY", "notificationId", " ", "incidentId", "i-1")));
        assertNull(PushDisplayPolicy.decide(data("channel", "GENERAL", "type", "ACCOUNT_APPROVED")));
    }

    @Test
    public void 띄우기_전_확인은_끝난_사건만_막고_확인하지_못하면_띄운다() {
        assertTrue(PushDisplayPolicy.shouldShow(IncidentActiveCheck.Result.ACTIVE));
        assertFalse(PushDisplayPolicy.shouldShow(IncidentActiveCheck.Result.ENDED));
        assertTrue(PushDisplayPolicy.shouldShow(IncidentActiveCheck.Result.UNKNOWN));
        assertEquals(IncidentActiveCheck.Result.UNKNOWN, IncidentActiveCheck.NOT_CONNECTED.check("n-1", "i-1", "t"));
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

    private static String[] concat(String[] a, String[] b) {
        String[] out = new String[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    @Test
    public void 대상자_번호는_UUID_그대로_담고_없으면_null이다() {
        PushDisplayPolicy.Decision withId = PushDisplayPolicy.decide(
            data("channel", "EMERGENCY", "notificationId", "n-1", "incidentId", "i-1", "recipientId", " r-1 ")
        );
        assertNotNull(withId);
        assertEquals("r-1", withId.recipientId);
        PushDisplayPolicy.Decision without = PushDisplayPolicy.decide(data("channel", "EMERGENCY", "notificationId", "n-1", "incidentId", "i-1"));
        assertNotNull(without);
        assertNull(without.recipientId);
    }
}
