package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.pose.Landmark
import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject

/** contracts `skeleton.ts`의 `SKELETON_SCHEMA_VERSION`·`LANDMARK_MODEL` */
private const val SKELETON_SCHEMA_VERSION = 2 // 숫자 허용: 클립 형식 버전(contracts 값, 설정값 아님)
private const val LANDMARK_MODEL = "mediapipe-pose-33"

/**
 * 좌표 클립을 contracts `SkeletonClip` 형식으로 만듭니다. 낙상([FallDetection])과 누움([LyingDetection])이 같은 형식을 씁니다(03 F-DET-03, F-DET-04 4번).
 * [epochOffsetMs]는 기기 시각(1970년부터의 밀리초)에서 프레임 시계를 뺀 값입니다. [clip]은 비어 있으면 안 됩니다.
 * 좌표는 클립 형식 버전 2(`[x, y, z, 신뢰도]`, contracts `ClipLandmark`)로 싣습니다. x·y·신뢰도는 0~1로 자르고, z는 자르지 않습니다.
 */
internal fun skeletonClipJson(clip: List<SkeletonFrame>, epochOffsetMs: Long): JSONObject {
    val startMs = clip.first().atMs
    val frames = JSONArray()
    clip.forEach { frame ->
        frames.put(
            JSONObject()
                .put("t", frame.atMs - startMs)
                .put("posture", frame.posture.name)
                .put("lm", landmarksJson(frame.landmarks)),
        )
    }
    return JSONObject()
        .put("fps", measuredFps(clip))
        .put("startAt", Instant.ofEpochMilli(startMs + epochOffsetMs).toString())
        .put("frames", frames)
        .put("schemaVersion", SKELETON_SCHEMA_VERSION)
        .put("landmarkModel", LANDMARK_MODEL)
}

/** 설정값이 아니라 이 클립에서 실제로 나온 빈도. 발열로 fps가 내려가거나 프레임이 빠져도 서버의 프레임 수 검사와 맞습니다. */
private fun measuredFps(clip: List<SkeletonFrame>): Double {
    val spanMs = clip.last().atMs - clip.first().atMs
    return if (spanMs > 0) roundFeature((clip.size - 1) * MS_PER_SEC / spanMs) else 1.0
}

/** 형식이 관절 33개를 요구하므로 사람이 없는 프레임은 신뢰도 0인 관절로 채웁니다(자세는 `UNKNOWN`). */
private fun landmarksJson(landmarks: List<Landmark>): JSONArray {
    val lm = JSONArray()
    PoseJoint.entries.forEach { joint ->
        val point = landmarks.getOrNull(joint.ordinal) ?: Landmark(0f, 0f, 0f, 0f)
        lm.put(JSONArray().put(unit(point.x)).put(unit(point.y)).put(roundCoordinate(point.z.toDouble())).put(unit(point.confidence)))
    }
    return lm
}

private fun unit(value: Float): Double = roundCoordinate(value.toDouble().coerceIn(0.0, 1.0))
