package cloud.carenoteai.detect.shadow

import cloud.carenoteai.detect.pose.Landmark
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sqrt

/**
 * 섀도 낙상 모델의 입력 특징(이슈 #596 할 일 2번). `ml/fall-pose-training/scripts/pose_features.py`의 `extract_features`를 그대로 옮겼습니다.
 * 창 하나(프레임 T개)를 받아 프레임마다 110개 값을 만듭니다. 순서와 계산은 학습 코드와 같아야 하므로 바꾸지 않습니다(`ShadowFeaturesTest`가 파이썬 값과 견줌).
 *
 * - 관절: MediaPipe 33개 중 [CORE_IDX]의 17개. 사람이 없는 프레임(관절 목록이 빔)은 33개 모두 0으로 봅니다(학습 자료와 같음).
 * - 프레임 값: 정규화한 x·y·z 51개 → visibility 17개 → 속도 dx·dy 34개 → 전역 운동 8개.
 * - z는 MediaPipe `full` 모델의 값 그대로입니다([Landmark.z]). 학습 좌표도 같은 모델에서 뽑았습니다.
 *
 * 숫자는 모두 학습 코드의 값이라 설정으로 옮기지 않습니다(설정값 아님).
 */
object ShadowFeatures {
    /** 학습 코드 `CORE_IDX`: 얼굴·손가락을 뺀 17개 관절 */
    val CORE_IDX = intArrayOf(0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32) // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)
    const val JOINTS = 17 // 숫자 허용: CORE_IDX 길이
    const val FEATURE_DIM = 110 // 숫자 허용: 17*4 + 17*2 + 8, 학습 코드 FEATURE_DIM

    private const val L_SHOULDER = 1 // 숫자 허용: CORE_IDX 안의 위치(관절 11)
    private const val R_SHOULDER = 2 // 숫자 허용: 관절 12
    private const val L_HIP = 7 // 숫자 허용: 관절 23
    private const val R_HIP = 8 // 숫자 허용: 관절 24
    private const val VALID_VISIBILITY = 0.05 // 숫자 허용: 학습 코드의 사람 있음 기준
    private const val MIN_TORSO_FOR_SCALE = 0.03 // 숫자 허용: 학습 코드
    private const val DEFAULT_SCALE = 0.2 // 숫자 허용: 학습 코드
    private const val MIN_SCALE = 0.05 // 숫자 허용: 학습 코드
    private const val NORM_CLIP = 5.0 // 숫자 허용: 학습 코드
    private const val MOTION_CLIP = 3.0 // 숫자 허용: 학습 코드
    private const val MIN_TILT_NORM = 1e-4 // 숫자 허용: 학습 코드
    private const val MIN_BOX = 1e-3 // 숫자 허용: 학습 코드
    private const val ASPECT_CLIP = 5.0 // 숫자 허용: 학습 코드

    /** [window]의 프레임마다 110개 값을 이어 붙인 배열(길이 T*110, 프레임 순서). 모델 입력 `[1, T, 110]`과 같은 순서입니다. */
    fun extract(window: List<List<Landmark>>): FloatArray {
        val t = window.size
        // 17관절 × [x, y, z, visibility]
        val core = Array(t) { f ->
            val person = window[f]
            Array(JOINTS) { j ->
                val lm = person.getOrNull(CORE_IDX[j])
                if (lm == null) doubleArrayOf(0.0, 0.0, 0.0, 0.0) else doubleArrayOf(lm.x.toDouble(), lm.y.toDouble(), lm.z.toDouble(), lm.confidence.toDouble())
            }
        }
        val vis = Array(t) { f -> DoubleArray(JOINTS) { j -> core[f][j][3].coerceIn(0.0, 1.0) } } // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)
        val valid = DoubleArray(t) { f -> if ((vis[f].maxOrNull() ?: 0.0) > VALID_VISIBILITY) 1.0 else 0.0 }

        val hipMid = Array(t) { f -> DoubleArray(3) { k -> 0.5 * (core[f][L_HIP][k] + core[f][R_HIP][k]) } } // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)
        val shMid = Array(t) { f -> DoubleArray(3) { k -> 0.5 * (core[f][L_SHOULDER][k] + core[f][R_SHOULDER][k]) } } // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)
        val torsoX = DoubleArray(t) { f -> shMid[f][0] - hipMid[f][0] }
        val torsoY = DoubleArray(t) { f -> shMid[f][1] - hipMid[f][1] }
        val torsoLen = DoubleArray(t) { f -> sqrt(torsoX[f] * torsoX[f] + torsoY[f] * torsoY[f]) }

        val validLens = torsoLen.filter { it > MIN_TORSO_FOR_SCALE }
        val scale = max(if (validLens.isEmpty()) DEFAULT_SCALE else median(validLens), MIN_SCALE)

        val norm = Array(t) { f ->
            Array(JOINTS) { j -> DoubleArray(3) { k -> ((core[f][j][k] - hipMid[f][k]) / scale).coerceIn(-NORM_CLIP, NORM_CLIP) * valid[f] } } // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)
        }
        val vel = Array(t) { f ->
            Array(JOINTS) { j ->
                DoubleArray(2) { k -> // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)
                    if (f == 0) 0.0 else ((norm[f][j][k] - norm[f - 1][j][k]) * valid[f] * valid[f - 1]).coerceIn(-MOTION_CLIP, MOTION_CLIP)
                }
            }
        }

        val hipY = DoubleArray(t) { hipMid[it][1] }
        val headY = DoubleArray(t) { core[it][0][1] }
        val dHipY = DoubleArray(t) { f -> if (f == 0) 0.0 else (hipY[f] - hipY[f - 1]) / scale }
        val dHeadY = DoubleArray(t) { f -> if (f == 0) 0.0 else (headY[f] - headY[f - 1]) / scale }
        val d2HipY = DoubleArray(t) { f -> if (f < 2) 0.0 else dHipY[f] - dHipY[f - 1] } // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)

        val out = FloatArray(t * FEATURE_DIM)
        for (f in 0 until t) {
            var i = f * FEATURE_DIM
            for (j in 0 until JOINTS) for (k in 0 until 3) out[i++] = finite(norm[f][j][k]) // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)
            for (j in 0 until JOINTS) out[i++] = finite(vis[f][j])
            for (j in 0 until JOINTS) for (k in 0 until 2) out[i++] = finite(vel[f][j][k]) // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)

            val tiltNorm = max(torsoLen[f], MIN_TILT_NORM)
            val xs = DoubleArray(JOINTS) { core[f][it][0] }
            val ys = DoubleArray(JOINTS) { core[f][it][1] }
            val boxW = max(xs.max() - xs.min(), MIN_BOX)
            val boxH = max(ys.max() - ys.min(), MIN_BOX)
            val glob = doubleArrayOf(
                hipY[f],
                dHipY[f].coerceIn(-MOTION_CLIP, MOTION_CLIP),
                d2HipY[f].coerceIn(-MOTION_CLIP, MOTION_CLIP),
                headY[f],
                dHeadY[f].coerceIn(-MOTION_CLIP, MOTION_CLIP),
                torsoX[f] / tiltNorm,
                torsoY[f] / tiltNorm,
                (boxW / boxH).coerceIn(0.0, ASPECT_CLIP),
            )
            for (g in glob) out[i++] = finite(g * valid[f])
        }
        return out
    }

    /** numpy `median`: 개수가 짝수면 가운데 둘의 평균 */
    private fun median(values: List<Double>): Double {
        val sorted = values.sorted()
        val mid = sorted.size / 2 // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)
        return if (sorted.size % 2 == 1) sorted[mid] else (sorted[mid - 1] + sorted[mid]) / 2 // 숫자 허용: 학습 코드와 같은 계산(관절 번호·좌표 칸·평균)
    }

    /** numpy `nan_to_num(nan=0, posinf=0, neginf=0)` */
    private fun finite(value: Double): Float = if (value.isFinite() && abs(value) <= Float.MAX_VALUE) value.toFloat() else 0f
}
