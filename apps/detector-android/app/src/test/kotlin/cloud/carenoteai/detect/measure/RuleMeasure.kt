package cloud.carenoteai.detect.measure

import cloud.carenoteai.detect.config.DetectionRules
import cloud.carenoteai.detect.judge.FallFeatures
import cloud.carenoteai.detect.judge.FallJudge
import cloud.carenoteai.detect.judge.FallScore
import cloud.carenoteai.detect.judge.secToMs
import cloud.carenoteai.detect.pose.PoseFrame
import java.util.Locale

// 앱의 [FallJudge]에 좌표를 그대로 넣고, 낙상 후보와 특징값을 읽어 집계합니다(#539). 판정 규칙과 기준값은 여기에 없습니다.

/** 클립 하나를 돌린 결과. 저장소·리포트에는 [summarize]의 집계만 남깁니다. */
data class ClipResult(
    val label: ClipLabel,
    /** 낙상 후보가 된 때(후보마다 하나) */
    val candidateTimesMs: List<Long>,
    /** 후보의 점수 가운데 가장 높은 값. 후보가 없으면 null */
    val candidateScore: Double?,
    /** 클립 안에서 가장 컸던 엉덩이 하강 속도(신체 길이/초) */
    val maxHipDropSpeed: Double,
    /** 클립 안에서 가장 컸던 몸통 각도 변화(도) */
    val maxTorsoChangeDeg: Double,
    val isHipDropMet: Boolean,
    val isTorsoChangeMet: Boolean,
    val isBoxFlipped: Boolean,
    /** 낙상 구간에 사람 없음 프레임이 있는지 */
    val isNobodyInFall: Boolean,
) {
    val isCandidate: Boolean get() = candidateTimesMs.isNotEmpty()
}

fun measureClip(rules: DetectionRules, frames: List<PoseFrame>, label: ClipLabel, startMs: Long = frames.first().timestampMs): ClipResult {
    val judge = FallJudge(rules)
    val score = FallScore(rules)
    val candidates = linkedMapOf<Long, FallFeatures>()
    var maxDrop = 0.0
    var maxTorso = 0.0
    var isDropMet = false
    var isTorsoMet = false
    var isFlipped = false
    for (frame in frames) {
        val now = frame.timestampMs
        judge.onFrame(frame) ?: continue
        judge.motionAt(now)?.let {
            maxDrop = maxOf(maxDrop, it.hipDropSpeed)
            maxTorso = maxOf(maxTorso, it.torsoChangeDeg)
            isDropMet = isDropMet || score.isHipDropped(it.hipDropSpeed)
            isTorsoMet = isTorsoMet || score.isTorsoChanged(it.torsoChangeDeg, it.torsoChangeSec)
            isFlipped = isFlipped || it.isBoxFlipped
        }
        val startedMs = judge.candidateStartedMs ?: continue
        candidates[startedMs] = checkNotNull(judge.candidateFeatures(now))
    }
    val isNobodyInFall = label.kind != null &&
        frames.any { it.landmarks.isEmpty() && it.timestampMs - startMs in label.fallStartMs..label.fallEndMs }
    return ClipResult(
        label = label,
        candidateTimesMs = candidates.keys.map { it - startMs },
        candidateScore = candidates.values.maxOfOrNull { score.of(it) },
        maxHipDropSpeed = maxDrop,
        maxTorsoChangeDeg = maxTorso,
        isHipDropMet = isDropMet,
        isTorsoChangeMet = isTorsoMet,
        isBoxFlipped = isFlipped,
        isNobodyInFall = isNobodyInFall,
    )
}

fun measureDataset(rules: DetectionRules, fps: Int, dataset: Dataset): List<ClipResult> = dataset.clips.map { (file, label) ->
    measureClip(rules, toPoseFrames(readNpy(file.readBytes()), fps, label.width, label.height), label)
}

private fun ratio(part: Int, whole: Int): String =
    if (whole == 0) "-" else "$part / $whole (${String.format(Locale.ROOT, "%.1f", part * 100.0 / whole)}%)"

private fun number(value: Double): String = String.format(Locale.ROOT, "%.2f", value)

private val PERCENTILES = listOf(0, 10, 25, 50, 75, 90, 100)

/** 가장 가까운 순위의 백분위수 */
private fun percentiles(values: List<Double>): String {
    if (values.isEmpty()) return PERCENTILES.joinToString(" | ") { "-" }
    val sorted = values.sorted()
    return PERCENTILES.joinToString(" | ") { number(sorted[Math.round(it / 100.0 * (sorted.size - 1)).toInt()]) }
}

/** 리포트에 옮기는 집계. 클립 이름이나 클립별 값은 담지 않습니다. */
fun summarize(rules: DetectionRules, results: List<ClipResult>): String {
    val falls = results.filter { it.label.kind != null }
    val others = results.filter { it.label.kind == null }
    val groups = listOf("낙상" to falls, "비낙상" to others)
    val out = StringBuilder()
    fun line(text: String = "") = out.appendLine(text)

    line("### 후보 비율")
    line()
    line("| 구분 | 후보로 잡음 | 후보 아님 |")
    line("|---|---|---|")
    groups.forEach { (name, group) ->
        line("| $name | ${ratio(group.count { it.isCandidate }, group.size)} | ${ratio(group.count { !it.isCandidate }, group.size)} |")
    }
    line()
    line("### 낙상 종류별 놓침(후보 아님)")
    line()
    line("| 종류 | 놓침 |")
    line("|---|---|")
    FallKind.entries.forEach { kind ->
        val group = falls.filter { it.label.kind == kind }
        line("| ${kind.korean} | ${ratio(group.count { !it.isCandidate }, group.size)} |")
    }
    line()
    line("### 조건별로 만족한 클립")
    line()
    line("클립 안 어느 때든 만족하면 셉니다. 후보는 하강과 각도 급변이 **같은 때** 함께 만족해야 합니다.")
    line()
    line("| 조건 | 낙상 | 비낙상 |")
    line("|---|---|---|")
    listOf<Pair<String, (ClipResult) -> Boolean>>(
        "엉덩이 하강" to { it.isHipDropMet },
        "몸통 각도 급변" to { it.isTorsoChangeMet },
        "박스 비율 전환" to { it.isBoxFlipped },
    ).forEach { (name, isMet) ->
        line("| $name | ${ratio(falls.count(isMet), falls.size)} | ${ratio(others.count(isMet), others.size)} |")
    }
    line()
    line("### 후보가 아닌 클립에 빠진 조건")
    line()
    line("| 클립 안에서 만족한 조건 | 낙상 | 비낙상 |")
    line("|---|---|---|")
    listOf<Triple<String, Boolean, Boolean>>(
        Triple("하강도 각도 급변도 없음", false, false),
        Triple("하강만 있음(각도 급변 없음)", true, false),
        Triple("각도 급변만 있음(하강 없음)", false, true),
        Triple("둘 다 있었지만 같은 때가 아님", true, true),
    ).forEach { (name, isDrop, isTorso) ->
        val (missedFalls, missedOthers) = listOf(falls, others).map { group ->
            group.count { !it.isCandidate && it.isHipDropMet == isDrop && it.isTorsoChangeMet == isTorso }
        }
        line("| $name | $missedFalls | $missedOthers |")
    }
    line()
    line("### 카메라 번호별 후보 비율")
    line()
    line("| 카메라 | 낙상 중 놓침 | 비낙상 중 후보 |")
    line("|---|---|---|")
    results.map { it.label.camera }.distinct().sorted().forEach { camera ->
        val fallGroup = falls.filter { it.label.camera == camera }
        val otherGroup = others.filter { it.label.camera == camera }
        line("| C$camera | ${ratio(fallGroup.count { !it.isCandidate }, fallGroup.size)} | ${ratio(otherGroup.count { it.isCandidate }, otherGroup.size)} |")
    }
    line()
    line("### 특징값 분포 (클립마다 가장 큰 값의 백분위수)")
    line()
    line("| 특징값 | 구분 | " + PERCENTILES.joinToString(" | ") { "p$it" } + " |")
    line("|---|---|" + PERCENTILES.joinToString("") { "---|" })
    groups.forEach { (name, group) -> line("| 하강 속도(신체 길이/초) | $name | ${percentiles(group.map { it.maxHipDropSpeed })} |") }
    groups.forEach { (name, group) -> line("| 각도 변화(도) | $name | ${percentiles(group.map { it.maxTorsoChangeDeg })} |") }
    line()
    line("### 점수 분포 (후보의 점수, 무동작 점수 없음)")
    line()
    line("| 점수 | 낙상 | 비낙상 |")
    line("|---|---|---|")
    results.mapNotNull { it.candidateScore }.distinct().sorted().forEach { value ->
        line("| ${number(value)} | ${falls.count { it.candidateScore == value }} | ${others.count { it.candidateScore == value }} |")
    }
    line("| 후보 없음 | ${falls.count { !it.isCandidate }} | ${others.count { !it.isCandidate }} |")
    line()
    line("### 낙상 후보 시각과 정답의 낙상 구간")
    line()
    val caught = falls.filter { it.isCandidate }
    val lateMs = secToMs(rules.torsoChangeWindowSec)
    val places = listOf<Pair<String, (Long, ClipLabel) -> Boolean>>(
        "구간 시작보다 먼저" to { at, label -> at < label.fallStartMs },
        "구간 안" to { at, label -> at in label.fallStartMs..label.fallEndMs },
        "구간 끝 뒤 `fall.torso_change_window_sec` 안" to { at, label -> at > label.fallEndMs && at <= label.fallEndMs + lateMs },
        "그보다 뒤" to { at, label -> at > label.fallEndMs + lateMs },
    )
    line("| 첫 후보의 시각 | 후보로 잡은 낙상 가운데 |")
    line("|---|---|")
    places.forEach { (name, isThere) ->
        line("| $name | ${ratio(caught.count { isThere(it.candidateTimesMs.first(), it.label) }, caught.size)} |")
    }
    line()
    val anyInside = caught.count { clip -> clip.candidateTimesMs.any { it in clip.label.fallStartMs..clip.label.fallEndMs + lateMs } }
    line("후보 가운데 하나라도 \"구간 시작 ~ 구간 끝 + `fall.torso_change_window_sec`\"에 든 낙상 클립: ${ratio(anyInside, caught.size)}")
    line()
    line("첫 후보 시각 − 낙상 시작(초)의 백분위수:")
    line()
    line("| " + PERCENTILES.joinToString(" | ") { "p$it" } + " |")
    line("|" + PERCENTILES.joinToString("") { "---|" })
    line("| ${percentiles(caught.map { (it.candidateTimesMs.first() - it.label.fallStartMs) / 1000.0 })} |")
    line()
    line("### 낙상 구간의 사람 없음 프레임")
    line()
    line("| 낙상 클립 | 클립 수 | 놓침 |")
    line("|---|---|---|")
    listOf("구간에 사람 없음 프레임이 있음" to true, "없음" to false).forEach { (name, isNobody) ->
        val group = falls.filter { it.isNobodyInFall == isNobody }
        line("| $name | ${group.size} | ${ratio(group.count { !it.isCandidate }, group.size)} |")
    }
    return out.toString()
}
