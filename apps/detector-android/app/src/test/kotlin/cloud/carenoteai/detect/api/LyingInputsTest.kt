package cloud.carenoteai.detect.api

import cloud.carenoteai.detect.config.DeviceSettings
import cloud.carenoteai.detect.config.InvalidDeviceConfigException
import cloud.carenoteai.detect.config.responseText
import cloud.carenoteai.detect.config.setDetection
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** 누움 판정이 받는 값: 설정의 `lying.*`·위치·기준선, 상태 조회의 `recoveryPending`, 기준선 저장(이슈 #175). */
class LyingInputsTest {
    @Test
    fun `설정 응답에서 누움 기준과 위치와 바닥 기준선을 읽는다`() {
        val settings = DeviceSettings.parse(responseText())
        assertEquals(60.0, settings.lying.stillWindowSec, 0.0)
        assertEquals(0.1, settings.lying.floorMarginRatio, 0.0)
        assertEquals(120.0, settings.lying.sleepStillMin, 0.0)
        assertEquals(5.0, settings.lying.afterRecoveryStillMin, 0.0)
        // 시험 응답: LIVING_ROOM, 기준선 0.82
        assertEquals(false, settings.isBedroom)
        assertEquals(0.82, settings.floorLineY!!, 0.0)
    }

    @Test
    fun `침실이면 isBedroom이 참이고 기준선이 비어 있으면 null이다`() {
        val text = responseText { it.getJSONObject("device").put("location", "BEDROOM").put("floorLineY", JSONObject.NULL) }
        val settings = DeviceSettings.parse(text)
        assertEquals(true, settings.isBedroom)
        assertNull(settings.floorLineY)
    }

    @Test
    fun `범위 밖 기준선은 쓰지 않고 설정 전체를 버리지도 않는다`() {
        val settings = DeviceSettings.parse(responseText { it.getJSONObject("device").put("floorLineY", 1.5) })
        assertNull(settings.floorLineY)
    }

    @Test
    fun `누움 기준이 빠진 설정은 버린다`() {
        try {
            DeviceSettings.parse(responseText { it.setDetection("lying.sleepStillMin", null) })
            fail("키가 없으면 InvalidDeviceConfigException이어야 한다")
        } catch (e: InvalidDeviceConfigException) {
            assertTrue(e.message!!.contains("lying.sleepStillMin"))
        }
    }

    private fun state(recoveryPending: Any?): StateFetchResult {
        val data = JSONObject().put("incidentMode", false).put("incidentId", JSONObject.NULL).put("recheckRequestId", JSONObject.NULL)
        if (recoveryPending != null) data.put("recoveryPending", recoveryPending)
        return DeviceStateApi.classify(200, JSONObject().put("data", data).toString())
    }

    @Test
    fun `상태 조회의 recoveryPending을 읽고 없으면 거짓으로 읽는다`() {
        assertTrue((state(true) as StateFetchResult.Received).state.isRecoveryPending)
        assertFalse((state(false) as StateFetchResult.Received).state.isRecoveryPending)
        assertFalse((state(null) as StateFetchResult.Received).state.isRecoveryPending)
    }

    @Test
    fun `상태 조회가 오래 실패하면 회복 확인 대기를 거짓으로 돌린다`() {
        val mode = cloud.carenoteai.detect.realtime.IncidentMode { }
        mode.onState(cloud.carenoteai.detect.realtime.DeviceState(false, null, null, isRecoveryPending = true), 1_000)
        assertTrue(mode.isRecoveryPending)
        mode.stopIfUnreachable(1_500, 1_000)
        assertTrue("아직 시간이 안 지남", mode.isRecoveryPending)
        mode.stopIfUnreachable(2_000, 1_000)
        assertFalse(mode.isRecoveryPending)
    }

    @Test
    fun `기준선 저장 요청 본문과 경로`() {
        assertEquals("/api/v1/devices/d1/calibration", DeviceCalibrationApi.calibrationPath("d1"))
        assertEquals(0.82, JSONObject(DeviceCalibrationApi.body(0.82)).getDouble("floorLineY"), 0.0)
    }

    @Test
    fun `기준선 저장 응답을 나눈다`() {
        val ok = JSONObject().put("data", JSONObject().put("floorLineY", 0.8)).toString()
        assertEquals(CalibrationResult.Saved(0.8), DeviceCalibrationApi.classify(200, ok))
        assertEquals(CalibrationResult.Failed(200), DeviceCalibrationApi.classify(200, "{}"))
        val revoked = JSONObject().put("error", JSONObject().put("code", "DEVICE_TOKEN_REVOKED")).toString()
        assertEquals(CalibrationResult.TokenRevoked, DeviceCalibrationApi.classify(401, revoked))
        assertEquals(CalibrationResult.Failed(400), DeviceCalibrationApi.classify(400, "{}"))
        assertEquals(CalibrationResult.Failed(500), DeviceCalibrationApi.classify(500, "oops"))
    }
}
