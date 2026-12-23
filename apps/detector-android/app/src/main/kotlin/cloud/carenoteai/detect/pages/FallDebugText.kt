package cloud.carenoteai.detect.pages

import android.content.Context
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import androidx.core.content.ContextCompat
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.judge.FallDebug
import cloud.carenoteai.detect.service.SkeletonPreview
import java.util.concurrent.TimeUnit

private const val PERCENT = 100 // 숫자 허용: 백분율 표시

/**
 * 스켈레톤 보기의 점수 상세(`DT-040`). 항목마다 붙은 점수·잰 값·기준을 한 줄씩 보이고, 붙은 줄은 초록, 붙지 않은 줄은 빨강으로 그립니다.
 * 항목 줄은 최근 가장 높았던 때의 값이고, "지금" 줄은 이 프레임의 값입니다.
 */
class FallDebugText(private val context: Context) {
    private val okColor = ContextCompat.getColor(context, R.color.skeleton_line)
    private val missColor = ContextCompat.getColor(context, R.color.skeleton_debug_miss)

    fun render(now: FallDebug, peak: FallDebug): CharSequence {
        val out = SpannableStringBuilder()
        val rules = peak.rules
        val features = peak.features
        val parts = peak.parts
        val threshold = rules.scoreThreshold

        out.line(if (threshold != null) text(R.string.debug_threshold, threshold) else text(R.string.debug_threshold_none))
        out.line(text(if (rules.requireLying) R.string.debug_confirm_lying else R.string.debug_confirm_not_standing, rules.stillConfirmSec))
        val peakSec = TimeUnit.MILLISECONDS.toSeconds(SkeletonPreview.PEAK_WINDOW_MS)
        out.line(text(R.string.debug_peak, peakSec, peak.score), threshold != null && peak.score >= threshold)
        out.line(text(R.string.debug_hip_drop, parts.hipDrop, rules.weightHipDrop, features.hipDropSpeed, peak.hipDropLimit), parts.hipDrop > 0)
        out.line(
            text(
                R.string.debug_torso, parts.torsoChange, rules.weightTorsoChange,
                features.torsoAngleChangeDeg, features.torsoAngleChangeSec, rules.torsoChangeDeg, rules.torsoChangeWindowSec,
            ),
            parts.torsoChange > 0,
        )
        out.line(text(R.string.debug_box, parts.boxFlip, rules.weightBoxFlip), parts.boxFlip > 0)
        out.line(text(R.string.debug_still, parts.still, rules.weightStill, features.stillSec, rules.stillAfterLyingSec), parts.still > 0)
        out.line(text(R.string.debug_time, parts.timeContext, rules.timeContextWeight), parts.timeContext > 0)
        out.line(text(if (peak.hasCandidate) R.string.debug_candidate_yes else R.string.debug_candidate_no), peak.hasCandidate)

        out.line("")
        val joints = now.joints
        out.line(
            text(R.string.debug_joints, mark(joints.shoulder), mark(joints.hip), mark(joints.knee), mark(joints.ankle)),
            joints.shoulder && joints.hip && joints.knee && joints.ankle,
        )
        val body = now.body
        if (body == null) {
            out.line(text(R.string.debug_body_unseen), false)
        } else {
            out.line(text(R.string.debug_body, body.torsoDeg, text(if (body.isLandscape) R.string.debug_box_landscape else R.string.debug_box_portrait)))
            val hipHeight = now.baseline?.hipHeightOf(body)
            out.line(if (hipHeight != null) text(R.string.debug_baseline, hipHeight * PERCENT) else text(R.string.debug_baseline_none))
        }
        return out.trimEnd()
    }

    private fun text(id: Int, vararg args: Any): String = context.getString(id, *args)

    private fun mark(isSeen: Boolean): String = text(if (isSeen) R.string.debug_mark_ok else R.string.debug_mark_miss)

    /** [isOk]가 있으면 앞에 표시를 붙이고 색을 바꿉니다. */
    private fun SpannableStringBuilder.line(value: String, isOk: Boolean? = null) {
        val start = length
        if (isOk != null) append(mark(isOk)).append(" ")
        append(value)
        if (isOk != null) setSpan(ForegroundColorSpan(if (isOk) okColor else missColor), start, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        append("\n")
    }
}
