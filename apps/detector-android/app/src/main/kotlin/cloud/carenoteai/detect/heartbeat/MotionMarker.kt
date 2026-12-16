package cloud.carenoteai.detect.heartbeat

import cloud.carenoteai.detect.judge.BodyPosition

/**
 * 마지막으로 움직임을 본 시각(`lastMotionAt`, 02 F-DEV-04, G-47, 부록 B 182번).
 * 어깨·엉덩이가 기준 자리에서 신체 길이의 `lying.still_move_ratio` 이상 움직이면 그 프레임 시각을 남기고 기준 자리를 옮깁니다.
 * 이동량은 판정과 같은 계산([BodyPosition.movementFrom])입니다. 프레임마다의 작은 흔들림이 쌓이지 않게 기준 자리와 견줍니다.
 * 움직였으면 `true`를 돌려줍니다(활동 요약의 활동량 지수가 씀, #113). 처음 본 자리와 견줄 같은 관절이 없을 때는 기준 자리만 바꾸고 움직임으로 보지 않습니다. 분석 스레드가 쓰고 heartbeat 스레드가 읽어 잠급니다.
 */
class MotionMarker {
    private var anchor: BodyPosition? = null

    /** 마지막 움직임 시각(기기 시각, 1970년부터의 밀리초). 아직 못 봤으면 `null` */
    @get:Synchronized
    var lastMotionEpochMs: Long? = null
        private set

    @Synchronized
    fun onBody(position: BodyPosition, bodyLength: Double, atEpochMs: Long, stillMoveRatio: Double): Boolean {
        val from = anchor
        if (from == null) {
            anchor = position
            return false
        }
        val moved = position.movementFrom(from, bodyLength)
        if (moved == null) {
            anchor = position
            return false
        }
        if (moved < stillMoveRatio) return false
        lastMotionEpochMs = atEpochMs
        anchor = position
        return true
    }
}
