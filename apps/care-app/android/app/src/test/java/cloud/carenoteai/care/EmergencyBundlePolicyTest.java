package cloud.carenoteai.care;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** 이슈 #181: 30초 안의 긴급 알림이 사건 둘 이상이면 "긴급 사건 n건" 하나로 묶고, 30초가 지나면 따로 뜬다. */
public class EmergencyBundlePolicyTest {

    @Test
    public void 첫_알림은_묶지_않는다() {
        EmergencyBundlePolicy.Result r = EmergencyBundlePolicy.record(null, 1_000L, "i-1");
        assertEquals(1, r.count);
        assertFalse(r.bundled());
    }

    @Test
    public void 사건_3건이_30초_안에_오면_세_번째에_긴급_사건_3건이다() {
        EmergencyBundlePolicy.Result a = EmergencyBundlePolicy.record(null, 0L, "i-1");
        EmergencyBundlePolicy.Result b = EmergencyBundlePolicy.record(a.state, 10_000L, "i-2");
        EmergencyBundlePolicy.Result c = EmergencyBundlePolicy.record(b.state, 29_999L, "i-3");
        assertTrue(b.bundled());
        assertEquals("긴급 사건 2건", b.title());
        assertEquals(3, c.count);
        assertEquals("긴급 사건 3건", c.title());
        assertEquals(java.util.Arrays.asList("i-1", "i-2", "i-3"), c.incidentIds);
    }

    @Test
    public void 같은_사건의_알림이_또_와도_건수는_늘지_않는다() {
        EmergencyBundlePolicy.Result a = EmergencyBundlePolicy.record(null, 0L, "i-1");
        EmergencyBundlePolicy.Result b = EmergencyBundlePolicy.record(a.state, 5_000L, "i-1");
        assertEquals(1, b.count);
        assertFalse(b.bundled());
    }

    @Test
    public void 창이_30초를_넘으면_새_창이라_따로_뜬다() {
        EmergencyBundlePolicy.Result a = EmergencyBundlePolicy.record(null, 0L, "i-1");
        EmergencyBundlePolicy.Result b = EmergencyBundlePolicy.record(a.state, 30_000L, "i-2");
        assertEquals(1, b.count);
        assertFalse(b.bundled());
        assertEquals(java.util.Arrays.asList("i-2"), b.incidentIds);
    }

    @Test
    public void 시계가_거꾸로_가거나_저장값이_깨졌으면_새_창으로_시작한다() {
        EmergencyBundlePolicy.Result a = EmergencyBundlePolicy.record(null, 50_000L, "i-1");
        assertEquals(1, EmergencyBundlePolicy.record(a.state, 10_000L, "i-2").count);
        assertEquals(1, EmergencyBundlePolicy.record("abc|i-1", 1L, "i-2").count);
        assertEquals(1, EmergencyBundlePolicy.record("garbage", 1L, "i-2").count);
    }
}
