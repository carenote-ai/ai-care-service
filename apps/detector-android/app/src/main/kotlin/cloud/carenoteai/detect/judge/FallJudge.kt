package cloud.carenoteai.detect.judge

import cloud.carenoteai.detect.config.DetectionRules
import cloud.carenoteai.detect.pose.PoseFrame

/** 프레임 하나의 판정 결과. 활동 요약(#113)은 [posture]와 [movement]를, 이벤트 전송(#112)은 [fall]을 씁니다. */
data class JudgedFrame(
    val atMs: Long,
    /** 다수결로 확정한 자세 */
    val posture: Posture,
    /** 바로 앞 프레임에서 움직인 양(신체 길이 대비). 둘 중 하나라도 사람을 못 봤거나 견줄 같은 관절이 없으면 0 */
    val movement: Double,
    /** 이 프레임에서 확정한 낙상. 낙상 하나에 한 번만 나옵니다. */
    val fall: FallDetection?,
    /** 이 프레임의 어깨·엉덩이 위치. 사람을 못 봤으면 `null`. heartbeat의 마지막 움직임 시각(#118)이 씁니다. 판정에는 다시 쓰지 않습니다. */
    val position: BodyPosition? = null,
    /** 이 프레임의 신체 길이. 아직 잴 수 없으면 `null` */
    val bodyLength: Double? = null,
    /** 이 프레임까지의 의심 점수와 근거. 화면 표시용이며 판정·전송에는 쓰지 않습니다. */
    val debug: FallDebug? = null,
)

/**
 * 자세 추출 결과만으로 낙상을 판정합니다(03 F-DET-01·02). 카메라·Android·기기 시계를 쓰지 않아 같은 좌표를 넣으면 늘 같은 결과가 나옵니다.
 *
 * 1. 후보: `fall.torso_change_window_sec` 안에 엉덩이 하강과 몸통 각도 급변이 함께 나타남
 * 2. 무동작 확인: 누운 채 이동량이 신체 길이의 `lying.still_move_ratio` 미만인 시간이 `alert.still_confirm_sec` 이상
 *    - 움직이면 그때부터 다시 셉니다.
 *    - 앉거나 선 자세가 `alert.recovery_hold_sec` 이상 이어지면 후보를 취소합니다.
 *    - `fall.require_lying`이 `false`이면 누움 조건을 건너뜁니다. 서 있지 않은 자세(앉음 포함)를 누운 자세처럼 무동작 확인에 넣고,
 *      선 자세만 `alert.recovery_hold_sec` 이상 이어질 때 취소합니다(03 F-DET-02 "누움 조건", #675).
 *      무동작 시간(`stillSec`)은 후보 시각이 아니라 후보 뒤 처음 서 있지 않은 자세가 된 때부터 셉니다.
 *      서 있는 프레임이 오면 세던 시간이 처음으로 돌아갑니다(누운 때와 같은 규칙).
 *    - `fall.require_lying`이 `false`(관리자 민감도 '시연(앉아도 감지)')이면 1번 후보가 없어도 서 있지 않은 자세가 되면 바로 후보로 봅니다
 *      (자세만 본 후보). 천천히·작게 앉으면 엉덩이 하강·몸통 급변이 나오지 않아 후보가 되지 않던 문제를 막습니다.
 *      자세만 본 후보는 일어나 취소해도 [cancelledCandidateCount]에 세지 않습니다(넘어지는 동작이 없었음).
 * 3. 확정: 점수가 `fall.score_threshold` 이상. `fall.require_lying`이 `false`이면 무동작 확인을 마친 것만으로 확정합니다(점수는 그대로 계산해 싣습니다).
 *    이때 확정 뒤 선 자세가 `alert.recovery_hold_sec` 이상 이어지기 전에는 자세만 본 후보를 다시 만들지 않아, 같은 자세가 이어져도 이벤트를 되풀이하지 않습니다.
 *
 * 모든 길이는 프레임 수가 아니라 프레임 시각으로 잽니다. `UNKNOWN`인 프레임은 빠진 프레임처럼 건너뛰고, 다시 보였을 때 앞뒤를 견줍니다.
 */
class FallJudge(private var rules: DetectionRules) {
    private var classifier = PostureClassifier(rules)
    private val vote = PostureVote(rules.voteWindowSec)
    private val bodyLength = BodyLength()
    private val baseline = StandingBaseline()
    private val buffer = SkeletonRingBuffer(rules.clipBeforeSec + rules.stillConfirmSec)
    private val track = MotionTrack(rules)
    private var score = FallScore(rules)

    private var lastFrameMs: Long? = null
    private var previousBody: BodyMeasure? = null
    private var candidate: Candidate? = null

    /** `fall.require_lying`이 `false`일 때 확정한 뒤 아직 일어서지 않았는지. 참인 동안 자세만 본 후보를 만들지 않습니다. */
    private var isWaitingUpright = false
    private var standingSinceMs: Long? = null

    /** 일어나서 취소한 낙상 후보 수. 활동 요약의 `cancelledFallCandidates`(#113)가 읽습니다. */
    @Volatile
    var cancelledCandidateCount: Int = 0
        private set

    // 아래 셋은 오프라인 측정(#539, 시험 소스의 `measure`)이 읽기만 하는 값입니다. 판정에는 쓰지 않습니다.

    /** 지금 확인 중인 낙상 후보가 된 때. 후보가 없으면 null */
    internal val candidateStartedMs: Long? get() = candidate?.startedMs

    /** 지금 후보의 특징값. `stillSec`은 [now]까지 센 값입니다. */
    internal fun candidateFeatures(now: Long): FallFeatures? = candidate?.let { it.features(it.stillSec(now)) }

    /** 후보를 정할 때 보는 [now]까지의 동작. 후보가 아니어도 나옵니다. */
    internal fun motionAt(now: Long): FallMotion? = track.motion(now)

    /**
     * 낙상 후보가 없을 때만 판정 값을 [next]로 바꾸고 true를 돌려줍니다(이슈 #632). 후보가 있으면 아무것도 바꾸지 않습니다.
     * 직전 좌표, 자세 다수결, 움직임 기록, 취소 수는 그대로 이어 갑니다. 구간 길이가 달라지면 다음 프레임에서 새 길이로 잘립니다.
     */
    @Synchronized
    fun tryUpdateRules(next: DetectionRules): Boolean {
        if (candidate != null) {
            return false
        }
        rules = next
        classifier = PostureClassifier(next)
        score = FallScore(next)
        vote.windowSec = next.voteWindowSec
        buffer.lengthSec = next.clipBeforeSec + next.stillConfirmSec
        track.rules = next
        return true
    }

    /**
     * 시각이 앞 프레임보다 늦지 않은 프레임은 버리고 null을 돌려줍니다.
     * [isSleepHoursAt]은 프레임 시각(이 판정기의 시계)이 평소 취침 시간대인지 돌려줍니다. 무동작 확인을 마친 뒤 점수를 낼 때마다 후보 시각으로 부릅니다.
     * 모르면 `null`이고 시간대 가점을 더하지 않습니다. 이 판정기는 기기 시계를 직접 읽지 않으므로 시각 변환은 부르는 쪽이 합니다.
     */
    @Synchronized
    fun onFrame(frame: PoseFrame, isSleepHoursAt: (frameMs: Long) -> Boolean? = { null }): JudgedFrame? {
        val now = frame.timestampMs
        if (lastFrameMs.let { it != null && now <= it }) {
            return null
        }
        lastFrameMs = now

        val body = BodyMeasure.of(frame, rules.minLandmarkConfidence)
        val rawPosture = classifier.classify(body)
        val posture = vote.add(now, rawPosture)
        buffer.add(SkeletonFrame(now, posture, frame.landmarks))
        val length = body?.let { bodyLength.update(now, it, rawPosture) }

        val before = previousBody
        val moved = if (before != null && body != null && length != null) body.position.movementFrom(before.position, length) else null
        previousBody = body

        updateUpright(now, posture)
        if (body != null && length != null) {
            baseline.update(now, body, rawPosture, rules.standingTorsoDeg)
            track.add(now, body, posture, baseline.current?.height ?: length)
            startCandidateIfFalling(now)
            startCandidateIfDown(now, posture)
        }
        val fall = updateCandidate(now, posture, length, isSleepHoursAt)
        return JudgedFrame(now, posture, moved ?: 0.0, fall, body?.position, length, debugOf(frame, body, fall, isSleepHoursAt))
    }

    /**
     * 확정하기 전에도 보이는 지금 점수와 근거. 확정 때와 같은 식([FallScore])입니다.
     * 이 프레임에서 확정했으면 확정한 값, 후보가 있으면 그 후보의 특징값, 없으면 최근 동작만으로 냅니다.
     * 후보가 없을 때는 시간대 가점을 넣지 않아 가만히 있으면 0입니다.
     */
    private fun debugOf(frame: PoseFrame, body: BodyMeasure?, fall: FallDetection?, isSleepHoursAt: (Long) -> Boolean?): FallDebug {
        val now = frame.timestampMs
        val current = candidate
        val features = when {
            fall != null -> fall.features
            current != null -> current.features(current.stillSec(now)).copy(isSleepHours = isSleepHoursAt(current.startedMs))
            else -> (track.motion(now) ?: FallMotion(0.0, 0.0, 0.0, false))
                .let { FallFeatures(it.hipDropSpeed, it.torsoChangeDeg, it.torsoChangeSec, it.isBoxFlipped, stillSec = 0.0) }
        }
        return FallDebug(
            atMs = now,
            features = features,
            parts = score.parts(features),
            hasCandidate = fall != null || current != null,
            rules = rules,
            joints = SeenJoints.of(frame, rules.minLandmarkConfidence),
            body = body,
            baseline = baseline.current,
        )
    }

    private fun startCandidateIfFalling(now: Long) {
        val current = candidate
        // 확인 중인 후보는 그대로 둡니다. 누웠다가 일어난 뒤 다시 넘어진 때와, 자세만 본 후보 중에 넘어지는 동작이 나온 때만 새 낙상으로 바꿉니다.
        if (current != null && !current.isPostureOnly && !(current.hasRisenAfterLying && !current.isWithinFallWindow(now))) {
            return
        }
        val motion = track.motion(now) ?: return
        if (score.isHipDropped(motion.hipDropSpeed) && score.isTorsoChanged(motion.torsoChangeDeg, motion.torsoChangeSec)) {
            candidate = Candidate(now)
        }
    }

    /** `fall.require_lying`이 `false`일 때만: 후보가 없고 서 있지 않은 자세면 자세만 본 후보를 만듭니다. */
    private fun startCandidateIfDown(now: Long, posture: Posture) {
        if (rules.requireLying || candidate != null || isWaitingUpright || posture == Posture.UNKNOWN || !isDown(posture)) {
            return
        }
        candidate = Candidate(now, isPostureOnly = true)
    }

    /** 확정 뒤 선 자세가 `alert.recovery_hold_sec` 이상 이어지면 다시 자세만 본 후보를 만들 수 있게 합니다. */
    private fun updateUpright(now: Long, posture: Posture) {
        when (posture) {
            Posture.UNKNOWN -> return
            Posture.STANDING -> {
                val since = standingSinceMs ?: now.also { standingSinceMs = it }
                if (now - since >= secToMs(rules.recoveryHoldSec)) {
                    isWaitingUpright = false
                }
            }
            else -> standingSinceMs = null
        }
    }

    private fun updateCandidate(now: Long, posture: Posture, length: Double?, isSleepHoursAt: (Long) -> Boolean?): FallDetection? {
        val current = candidate ?: return null
        if (current.isWithinFallWindow(now)) {
            track.motion(now)?.let(current::collect)
        }
        val clip = current.clip
        if (clip == null && posture != Posture.STANDING && posture != Posture.UNKNOWN) {
            // 넘어진 때: 다수결은 실제 자세보다 조금 늦습니다. 마지막 자세가 `STANDING`이면 서버가 좌표를 어긋난 것으로 보므로 바뀐 때까지 담습니다.
            // 사람이 안 보이는(`UNKNOWN`) 프레임은 넘어진 때로 보지 않습니다. 뒤 길이가 실제로 넘어지기 전에 끝나지 않게 합니다(#785).
            current.clip = buffer.last(rules.clipBeforeSec).toMutableList()
            current.clipDownAtMs = now
        } else if (clip != null && now - (current.clipDownAtMs ?: now) <= secToMs(rules.clipAfterSec)) {
            // 넘어진 때 뒤 `fall.clip_after_sec`까지 이어 담습니다(#785). 확정을 기다리게 하지 않고, 그 전에 확정되면 확정 때까지만 담습니다.
            buffer.latest()?.let(clip::add)
        }
        if (posture == Posture.UNKNOWN) {
            return null
        }
        val wasUnseenLong = now - current.lastSeenMs >= secToMs(rules.stillConfirmSec)
        current.lastSeenMs = now
        if (!isDown(posture)) {
            if (wasUnseenLong) {
                candidate = null
            } else {
                recover(current, now)
            }
            return null
        }

        val position = track.position(now)
        val isStill = current.isStillAt(position, length)
        if (wasUnseenLong && isStill != true) {
            // 오래 보이지 않다가 다른 자리에 누워 있으면 그 낙상이 이어진 것으로 볼 수 없습니다.
            candidate = null
            return null
        }
        current.lie(now, position, isStill != false)
        return confirm(current, now, isSleepHoursAt)
    }

    /** 무동작 확인에 넣는 자세. `requireLying`이 `true`면 지금처럼 `LYING`만, `false`면 `STANDING`이 아닌 자세입니다(`UNKNOWN`은 앞에서 건너뜀). */
    private fun isDown(posture: Posture): Boolean = if (rules.requireLying) posture == Posture.LYING else posture != Posture.STANDING

    private fun recover(current: Candidate, now: Long) {
        current.stopLying()
        val since = current.uprightSinceMs ?: now.also { current.uprightSinceMs = it }
        if (now - since >= secToMs(rules.recoveryHoldSec)) {
            candidate = null
            if (!current.isPostureOnly) {
                cancelledCandidateCount += 1
            }
        }
    }

    private fun confirm(current: Candidate, now: Long, isSleepHoursAt: (Long) -> Boolean?): FallDetection? {
        val stillSec = current.stillSec(now)
        if (stillSec < rules.stillConfirmSec) {
            return null
        }
        val features = current.features(stillSec).copy(isSleepHours = isSleepHoursAt(current.startedMs))
        val total = score.of(features)
        val threshold = rules.scoreThreshold
        // 점수 기준이 비어 있으면(null) 어느 묶음이든 이벤트를 내지 않습니다(F-DET-02).
        // `fall.require_lying`이 `false`이면 점수가 모자라도 무동작 기준 시간을 '넘은' 첫 프레임에 확정합니다. 기준 시간과 같은 프레임에서는 "누운 뒤 움직임 적음"이 아직 빠져 있기 때문입니다.
        val isPostureEnough = !rules.requireLying && stillSec > rules.stillConfirmSec
        if (threshold != null && (total >= threshold || isPostureEnough)) {
            candidate = null
            isWaitingUpright = !rules.requireLying
            return FallDetection(current.startedMs, now, total, features, current.finishedClip() ?: withoutTrailingStanding(buffer.last(rules.clipBeforeSec)))
        }
        // "누운 뒤 움직임 적음"은 기준 시간을 '넘어야' 점수가 붙어서, 무동작 확인이 막 끝난 프레임에는 아직 빠져 있을 수 있습니다.
        if (rules.requireLying && score.isStillLongEnough(stillSec)) {
            candidate = null
        }
        return null
    }

    /** 끝의 선 자세 프레임을 뺍니다. 마지막 자세가 `STANDING`이면 서버가 좌표를 어긋난 것으로 봅니다. 모두 선 자세면 그대로 둡니다. */
    private fun withoutTrailingStanding(frames: List<SkeletonFrame>): List<SkeletonFrame> =
        frames.dropLastWhile { it.posture == Posture.STANDING }.ifEmpty { frames }

    /** 확인 중인 낙상 후보 하나 */
    private inner class Candidate(val startedMs: Long, val isPostureOnly: Boolean = false) {
        var clip: MutableList<SkeletonFrame>? = null

        /** 클립의 기준인 넘어진 때(서 있지 않은 자세가 된 때) */
        var clipDownAtMs: Long? = null

        /** 보낼 클립. 넘어진 뒤 잠깐 일어선 끝 프레임은 빼서 마지막 자세가 `STANDING`이 되지 않게 합니다. */
        fun finishedClip(): List<SkeletonFrame>? = clip?.let(::withoutTrailingStanding)?.ifEmpty { null }
        var lastSeenMs: Long = startedMs
        var uprightSinceMs: Long? = null
        var hasRisenAfterLying = false
            private set

        private var hasLain = false
        private var stillSinceMs: Long? = null
        private var stillPosition: BodyPosition? = null
        private var best: FallMotion? = null

        /** 넘어지는 동작을 모으는 구간. 후보가 된 뒤에도 몸이 다 눕기까지 `fall.torso_change_window_sec`만큼 더 봅니다. */
        fun isWithinFallWindow(now: Long): Boolean = now - startedMs <= secToMs(rules.torsoChangeWindowSec)

        fun collect(motion: FallMotion) {
            best = best?.strongest(motion) ?: motion
        }

        /** 무동작을 세기 시작한 자리에 그대로 있는지. 견줄 같은 관절이 없으면(이 프레임만 못 봄, 보이는 쪽이 바뀜) null이고, 움직인 것으로 보지 않습니다. */
        fun isStillAt(position: BodyPosition?, length: Double?): Boolean? {
            val from = stillPosition ?: return false
            if (position == null || length == null) {
                return null
            }
            return position.movementFrom(from, length)?.let { it < rules.stillMoveRatio }
        }

        fun lie(now: Long, position: BodyPosition?, isStill: Boolean) {
            uprightSinceMs = null
            hasLain = true
            if (isStill) {
                // 가려졌던 쪽이 처음 보이면 그 자리를 기준에 더합니다. 이미 아는 쪽의 기준은 바꾸지 않아 조금씩 움직인 것도 쌓입니다.
                stillPosition = position?.let { stillPosition?.fillFrom(it) } ?: stillPosition
            } else {
                stillPosition = position
                stillSinceMs = if (position != null) now else null
            }
        }

        fun stopLying() {
            hasRisenAfterLying = hasRisenAfterLying || hasLain
            stillSinceMs = null
            stillPosition = null
        }

        fun stillSec(now: Long): Double = stillSinceMs?.let { roundFeature((now - it) / MS_PER_SEC) } ?: 0.0

        fun features(stillSec: Double): FallFeatures {
            // 자세만 본 후보(`fall.require_lying`이 `false`)는 넘어지는 동작이 없으면 동작 특징값이 모두 0입니다.
            val motion = best ?: FallMotion(0.0, 0.0, 0.0, false)
            return FallFeatures(motion.hipDropSpeed, motion.torsoChangeDeg, motion.torsoChangeSec, motion.isBoxFlipped, stillSec)
        }
    }
}
