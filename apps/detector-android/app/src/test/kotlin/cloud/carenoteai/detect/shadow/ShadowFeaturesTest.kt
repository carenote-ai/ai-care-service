package cloud.carenoteai.detect.shadow

import cloud.carenoteai.detect.pose.Landmark
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Kotlin 특징 계산이 학습 코드(`ml/fall-pose-training/scripts/pose_features.py`의 `extract_features`)와 같은 값을 내는지 봅니다(이슈 #596 할 일 3번).
 * 기대값은 src/test/resources/shadow/make_features_fixture.py가 손으로 만든 작은 좌표(실제 좌표 아님)로 만든 features_fixture.json입니다.
 */
class ShadowFeaturesTest {
    private val fixture = JSONObject(checkNotNull(javaClass.getResource("/shadow/features_fixture.json")).readText())
    private val frames = fixture.getInt("frames")
    private val missing = fixture.getInt("missing")

    /** make_features_fixture.py의 `window()`와 같은 식 */
    private fun fixtureWindow(): List<List<Landmark>> = (0 until frames).map { t ->
        if (t == missing) {
            emptyList()
        } else {
            (0 until 33).map { j ->
                Landmark(
                    x = (0.30 + 0.010 * j + 0.020 * t).toFloat(),
                    y = (0.20 + 0.015 * j + 0.030 * t * (if (t % 2 == 0) 1 else -1)).toFloat(),
                    z = (-0.10 + 0.005 * j - 0.010 * t).toFloat(),
                    confidence = (((j * 7 + t * 3) % 10) / 10.0).toFloat(),
                )
            }
        }
    }

    @Test
    fun `고정 입력에서 학습 코드와 같은 값을 낸다`() {
        val expected = fixture.getJSONArray("expected")
        val actual = ShadowFeatures.extract(fixtureWindow())
        assertEquals(frames * ShadowFeatures.FEATURE_DIM, expected.length())
        assertEquals(expected.length(), actual.size)
        for (i in actual.indices) {
            val frame = i / ShadowFeatures.FEATURE_DIM
            val feature = i % ShadowFeatures.FEATURE_DIM
            assertEquals("프레임 $frame 특징 $feature", expected.getDouble(i), actual[i].toDouble(), TOLERANCE)
        }
    }

    @Test
    fun `사람이 없는 프레임은 110개 모두 0이다`() {
        val actual = ShadowFeatures.extract(fixtureWindow())
        val from = missing * ShadowFeatures.FEATURE_DIM
        assertTrue((from until from + ShadowFeatures.FEATURE_DIM).all { actual[it] == 0f })
    }

    @Test
    fun `모두 사람이 없어도 값이 유한하고 0이다`() {
        val actual = ShadowFeatures.extract(List(45) { emptyList() })
        assertEquals(45 * ShadowFeatures.FEATURE_DIM, actual.size)
        assertTrue(actual.all { it == 0f })
    }

    private companion object {
        /** float32 계산 순서 차이만 허용합니다. */
        const val TOLERANCE = 1e-4
    }
}
