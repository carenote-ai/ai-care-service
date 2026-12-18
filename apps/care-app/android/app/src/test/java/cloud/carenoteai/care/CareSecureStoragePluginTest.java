package cloud.carenoteai.care;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class CareSecureStoragePluginTest {

    @Test
    public void 웹_화면이_쓰는_네_키만_허용한다() {
        assertTrue(CareSecureStoragePlugin.isAllowed("refreshToken"));
        assertTrue(CareSecureStoragePlugin.isAllowed("offlineRecipients"));
        assertTrue(CareSecureStoragePlugin.isAllowed("offlineViewLogs"));
        assertTrue(CareSecureStoragePlugin.isAllowed("visitLogDraft"));
    }

    @Test
    public void 다른_키와_빈_키는_거절한다() {
        assertFalse(CareSecureStoragePlugin.isAllowed("accessToken"));
        assertFalse(CareSecureStoragePlugin.isAllowed(""));
        assertFalse(CareSecureStoragePlugin.isAllowed(null));
    }
}
