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
        assertEquals("?tapNotificationId=" + N + "&tapIncidentId=" + I + "&tapRecipientId=" + R, EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", N, I, R));
    }

    @Test
    public void 대상자_번호가_없거나_UUID가_아니면_그_값만_뺀다() {
        String expected = "?tapNotificationId=" + N + "&tapIncidentId=" + I;
        assertEquals(expected, EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", N, I, null));
        assertEquals(expected, EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", N, I, "김순자"));
    }

    @Test
    public void 일반_채널이거나_ID가_UUID가_아니면_원격_화면_그대로() {
        assertNull(EmbeddedLaunchPolicy.embeddedQuery("GENERAL", N, I, R));
        assertNull(EmbeddedLaunchPolicy.embeddedQuery(null, N, I, R));
        assertNull(EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", "n-1", I, R));
        assertNull(EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", N, "../x?y=1", R));
        assertNull(EmbeddedLaunchPolicy.embeddedQuery("EMERGENCY", N, null, R));
    }
}
