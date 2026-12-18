package cloud.carenoteai.care;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class EmbeddedLaunchPolicyTest {

    private static final String N = "44444444-4444-4444-8444-444444444444";
    private static final String I = "55555555-5555-4555-8555-555555555555";
    private static final String R = "11111111-1111-4111-8111-111111111111";

    @Test
    public void 긴급_알림_누름은_내장_화면_쿼리를_만든다() {
        assertEquals("?tapNotificationId=" + N + "&tapIncidentId=" + I + "&tapRecipientId=" + R, EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", null, N, I, R));
    }

    @Test
    public void 묶음_알림_누름은_쿼리에_tapBundle을_더한다() {
        assertEquals(
            "?tapNotificationId=" + N + "&tapIncidentId=" + I + "&tapBundle=1",
            EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", null, N, I, null, true)
        );
        assertEquals(
            "?tapNotificationId=" + N + "&tapIncidentId=" + I,
            EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", null, N, I, null, false)
        );
    }

    @Test
    public void 대상자_번호가_없거나_UUID가_아니면_그_값만_뺀다() {
        String expected = "?tapNotificationId=" + N + "&tapIncidentId=" + I;
        assertEquals(expected, EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", null, N, I, null));
        assertEquals(expected, EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", null, N, I, "김순자"));
    }

    @Test
    public void 일반_채널이거나_ID가_UUID가_아니면_원격_화면_그대로() {
        assertNull(EmbeddedLaunchPolicy.embeddedQuery("GENERAL", null, N, I, R));
        assertNull(EmbeddedLaunchPolicy.embeddedQuery(null, null, N, I, R));
        assertNull(EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", null, "n-1", I, R));
        assertNull(EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", null, N, "../x?y=1", R));
        assertNull(EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", null, N, null, R));
    }

    @Test
    public void 알림_종류를_쿼리에_싣고_형식이_맞지_않으면_뺀다() {
        String base = "?tapNotificationId=" + N + "&tapIncidentId=" + I;
        assertEquals(base + "&tapType=DISPATCH_CHECK", EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", "DISPATCH_CHECK", N, I, null));
        assertEquals(base, EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", "x&y=1", N, I, null));
    }

    @Test
    public void 닫은_뒤_확인_알림은_원격_화면_그대로() {
        assertNull(EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", "INCIDENT_CLOSE_CHECK", N, I, R));
    }
}
