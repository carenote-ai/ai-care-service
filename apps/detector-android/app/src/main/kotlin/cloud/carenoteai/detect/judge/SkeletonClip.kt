package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.pose.Landmark

/** 링버퍼와 클립의 한 프레임. 좌표만 두고 영상은 두지 않습니다. 사람이 없으면 [landmarks]가 비어 있습니다. */
data class SkeletonFrame(val atMs: Long, val posture: Posture, val landmarks: List<Landmark>)

/**
 * 최근 좌표를 메모리에만 보관합니다. 길이는 `fall.clip_before_sec` + `alert.still_confirm_sec`입니다(03 F-DET-01 5번).
 * 넘어진 때 뒤(`fall.clip_after_sec`)는 버퍼가 아니라 후보가 프레임마다 이어 담습니다(#785).
 */
class SkeletonRingBuffer(var lengthSec: Double) {
    private val frames = ArrayDeque<SkeletonFrame>()

    fun add(frame: SkeletonFrame) {
        frames.addLast(frame)
        while (frames.first().atMs < frame.atMs - secToMs(lengthSec)) {
            frames.removeFirst()
        }
    }

    /** 가장 최근 프레임 */
    fun latest(): SkeletonFrame? = frames.lastOrNull()

    /** 가장 최근 [sec]초의 프레임. 원본이 버퍼에서 지워져도 남도록 복사합니다. */
    fun last(sec: Double): List<SkeletonFrame> {
        val from = (frames.lastOrNull() ?: return emptyList()).atMs - secToMs(sec)
        return frames.filter { it.atMs >= from }
    }
}
