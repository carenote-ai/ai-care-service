package cloud.carenoteai.care;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ExternalUrlPolicyTest {

    @Test
    public void https_주소는_연다() {
        assertTrue(ExternalUrlPolicy.isOpenable("https://carenote-ai.cloud/download/care-app/latest.apk", false));
    }

    @Test
    public void http는_개발용_빌드에서만_연다() {
        assertFalse(ExternalUrlPolicy.isOpenable("http://192.168.0.10:5173/x", false));
        assertTrue(ExternalUrlPolicy.isOpenable("http://192.168.0.10:5173/x", true));
    }

    @Test
    public void 다른_형식과_이상한_주소는_열지_않는다() {
        assertFalse(ExternalUrlPolicy.isOpenable("intent://x#Intent;scheme=https;end", true));
        assertFalse(ExternalUrlPolicy.isOpenable("file:///sdcard/a.apk", true));
        assertFalse(ExternalUrlPolicy.isOpenable("javascript:alert(1)", true));
        assertFalse(ExternalUrlPolicy.isOpenable("https://user:pw@evil.example/", true));
        assertFalse(ExternalUrlPolicy.isOpenable("https://", true));
        assertFalse(ExternalUrlPolicy.isOpenable(null, true));
        assertFalse(ExternalUrlPolicy.isOpenable("", true));
        assertFalse(ExternalUrlPolicy.isOpenable("https://a.example/" + "x".repeat(2100), true));
    }
}
