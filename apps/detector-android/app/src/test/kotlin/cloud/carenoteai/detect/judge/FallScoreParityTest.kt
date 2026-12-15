package cloud.carenoteai.detect.judge

import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 서버 시험 `backend/api/src/devices/fall-verification-parity.test.ts`와 같은 파일을 읽습니다. */
class FallScoreParityTest {
    private val fixtures = File(System.getProperty("detector.fallFixturesDir")!!)

    @Test
    fun `같은 특징값에 서버와 같은 점수를 낸다`() {
        val root = JSONObject(File(fixtures, "fall-score-cases.json").readText())
        val fall = root.getJSONObject("fall")
        val score = FallScore(
            TEST_RULES.copy(
                hipDropWindowSec = fall.getDouble("hip_drop_window_sec"),
                hipDropRatio = fall.getDouble("hip_drop_ratio"),
                torsoChangeDeg = fall.getDouble("torso_change_deg"),
                torsoChangeWindowSec = fall.getDouble("torso_change_window_sec"),
                stillAfterLyingSec = fall.getDouble("still_after_lying_sec"),
                weightHipDrop = fall.getDouble("weight_hip_drop"),
                weightTorsoChange = fall.getDouble("weight_torso_change"),
                weightBoxFlip = fall.getDouble("weight_box_flip"),
                weightStill = fall.getDouble("weight_still"),
                timeContextWeight = fall.getDouble("time_context_weight"),
            ),
        )
        val cases = root.getJSONArray("cases")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val f = case.getJSONObject("features")
            val features = FallFeatures(
                f.getDouble("hipDropSpeed"),
                f.getDouble("torsoAngleChangeDeg"),
                f.getDouble("torsoAngleChangeSec"),
                f.getBoolean("boxRatioFlipped"),
                f.getDouble("stillSec"),
                // 취침 시간대를 모르면 칸이 없습니다(이벤트에 싣지 않음).
                if (f.has("isSleepHours")) f.getBoolean("isSleepHours") else null,
            )
            assertEquals(case.getString("name"), case.getDouble("score"), score.of(features), 0.0)
        }
    }

    /** 앱이 만든 이벤트를 서버 시험이 계약과 서버 최종 확인으로 검사할 수 있게, 견본 파일과 같은지 봅니다. 파일을 작게 두려고 클립을 2초로 줄였습니다. */
    @Test
    fun `합성 좌표로 만든 이벤트가 서버 시험이 읽는 견본과 같다`() {
        val rules = TEST_RULES.copy(clipBeforeSec = 2.0)
        val frames = scene(fps = 5.0) { nobody(1.0); hold(Doll.STANDING, 1.0); move(Doll.FLOOR, 0.6); hold(Doll.FLOOR, 40.0) }
        val payload = judge(frames, rules).falls.single().toPayload(1_780_000_000_000)
        val actual = JSONObject().put("clip_before_sec", 2).put("payload", payload)
        File("build/fall-detected-payload.json").writeText("$actual\n")
        val expected = JSONObject(File(fixtures, "fall-detected-payload.json").readText())
        assertEquals("앱이 만드는 이벤트가 바뀌었습니다. app/build/fall-detected-payload.json과 견주세요.", plain(expected), plain(JSONObject("$actual")))
    }

    /** 키 순서와 상관없이 견줄 수 있게 Map·List로 바꿉니다. */
    private fun plain(value: Any?): Any? = when (value) {
        is JSONObject -> value.keys().asSequence().associateWith { plain(value.get(it)) }
        is JSONArray -> (0 until value.length()).map { plain(value.get(it)) }
        is Number -> value.toDouble()
        else -> value
    }
}
