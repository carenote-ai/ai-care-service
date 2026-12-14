package cloud.carenoteai.detect

import cloud.carenoteai.detect.pages.PermissionChecklist
import cloud.carenoteai.detect.pages.RequiredPermission
import org.junit.Assert.assertEquals
import org.junit.Test

class PermissionChecklistTest {
    @Test
    fun `빠진 권한만 순서대로 돌려준다`() {
        val missing = PermissionChecklist.missing(
            mapOf(
                RequiredPermission.CAMERA to true,
                RequiredPermission.NOTIFICATION to false,
                RequiredPermission.OVERLAY to true,
            ),
        )
        assertEquals(listOf(RequiredPermission.NOTIFICATION, RequiredPermission.BATTERY_OPTIMIZATION), missing)
    }

    @Test
    fun `모두 허용되면 빈 목록`() {
        assertEquals(emptyList<RequiredPermission>(), PermissionChecklist.missing(RequiredPermission.entries.associateWith { true }))
    }
}
