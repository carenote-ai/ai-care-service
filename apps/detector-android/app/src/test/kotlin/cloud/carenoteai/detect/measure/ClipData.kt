package cloud.carenoteai.detect.measure

import cloud.carenoteai.detect.judge.PoseJoint
import cloud.carenoteai.detect.pose.Landmark
import cloud.carenoteai.detect.pose.PoseFrame
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.ZipFile
import org.json.JSONObject

// AI Hub 71641에서 뽑은 좌표와 정답을 읽어 앱의 좌표 묶음으로 바꿉니다(#539). 자료는 저장소에 없고 믿을 수 없는 데이터로 읽습니다.

/** 자료의 좌표를 뽑은 빈도 */
const val SOURCE_FPS = 60

/** 관절 하나의 값: x, y, z, visibility */
const val CHANNELS = 4

private const val MS_PER_SEC = 1000.0

/** `프레임 × 33 × [x, y, z, visibility]` float32 */
class PoseArray(val frameCount: Int, private val values: FloatArray) {
    init {
        require(values.size == frameCount * PoseJoint.entries.size * CHANNELS) { "좌표 수가 모양과 다릅니다." }
    }

    fun value(frame: Int, joint: Int, channel: Int): Float = values[(frame * PoseJoint.entries.size + joint) * CHANNELS + channel]

    /** 사람을 못 찾은 프레임은 모든 값이 0입니다. */
    fun isNobody(frame: Int): Boolean {
        val size = PoseJoint.entries.size * CHANNELS
        return (frame * size until (frame + 1) * size).all { values[it] == 0f }
    }
}

private val NPY_SHAPE = Regex("""'shape': \((\d+), (\d+), (\d+)\)""")

/** numpy `.npy` 형식 1.0 가운데 이 자료가 쓰는 모양(`<f4`, C 순서)만 읽습니다. 객체(pickle) 배열은 받지 않습니다. */
fun readNpy(bytes: ByteArray): PoseArray {
    val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    val magic = ByteArray(6).also { buffer.get(it) }
    require(magic[0] == 0x93.toByte() && String(magic, 1, 5, Charsets.US_ASCII) == "NUMPY") { "npy 파일이 아닙니다." }
    require(buffer.get().toInt() == 1) { "npy 1.0만 읽습니다." }
    buffer.get()
    val header = ByteArray(buffer.short.toInt()).also { buffer.get(it) }.toString(Charsets.US_ASCII)
    require("'descr': '<f4'" in header && "'fortran_order': False" in header) { "float32 C 순서만 읽습니다." }
    val (frames, joints, channels) = requireNotNull(NPY_SHAPE.find(header)) { "모양을 읽지 못했습니다." }.destructured
    require(joints.toInt() == PoseJoint.entries.size && channels.toInt() == CHANNELS) { "프레임 × 33 × 4 모양이 아닙니다." }
    val count = frames.toInt() * joints.toInt() * channels.toInt()
    require(buffer.remaining() == count * Float.SIZE_BYTES) { "좌표 길이가 모양과 다릅니다." }
    val values = FloatArray(count)
    buffer.asFloatBuffer().get(values)
    return PoseArray(frames.toInt(), values)
}

/**
 * 60fps를 [fps]로 줄여 앱의 좌표 묶음으로 바꿉니다. 신뢰도는 visibility입니다.
 * 사람 없음 프레임은 앱처럼 빈 관절 목록이고, 0~1을 벗어난 x·y는 앱처럼 판정에 그대로 넣습니다(자르는 것은 서버로 보낼 때뿐).
 */
fun toPoseFrames(array: PoseArray, fps: Int, width: Int, height: Int): List<PoseFrame> {
    require(fps > 0 && SOURCE_FPS % fps == 0) { "60fps를 나눠떨어지는 fps만 씁니다: $fps" }
    return (0 until array.frameCount step SOURCE_FPS / fps).map { i ->
        val landmarks = if (array.isNobody(i)) {
            emptyList()
        } else {
            PoseJoint.entries.indices.map { j -> Landmark(array.value(i, j, 0), array.value(i, j, 1), array.value(i, j, 2), array.value(i, j, 3)) }
        }
        PoseFrame(landmarks, width, height, frameMs(i))
    }
}

/** 원본 [frame]번째 프레임의 시각 */
fun frameMs(frame: Int): Long = Math.round(frame * MS_PER_SEC / SOURCE_FPS)

/** [labelName]은 정답의 `scene_cat_name`입니다. `fall_type`은 넘어진 까닭(걸려, 미끄러져 등)이라 쓰지 않습니다. */
enum class FallKind(val labelName: String, val korean: String) {
    FRONT("전면낙상", "전면"),
    BACK("후면낙상", "후면"),
    SIDE("측면낙상", "측면"),
}

/** 정답. [kind]가 null이면 비낙상이고, 낙상 구간은 낙상일 때만 뜻이 있습니다. */
data class ClipLabel(val kind: FallKind?, val fallStartMs: Long, val fallEndMs: Long, val width: Int, val height: Int, val camera: Int)

private val RESOLUTION = Regex("""(\d+)\s*[Xx]\s*(\d+)""")

fun parseLabel(json: String): ClipLabel {
    val root = JSONObject(json)
    val scene = root.getJSONObject("scene_info")
    val isFall = when (scene.getString("scene_IsFall")) {
        "낙상" -> true
        "비낙상" -> false
        else -> error("낙상 여부를 읽지 못했습니다.")
    }
    val kind = if (isFall) FallKind.entries.single { it.labelName == scene.getString("scene_cat_name") } else null
    val sensor = root.getJSONObject("sensordata")
    val (width, height) = requireNotNull(RESOLUTION.find(root.getJSONObject("metadata").getString("scene_res"))) { "해상도를 읽지 못했습니다." }.destructured
    return ClipLabel(
        kind = kind,
        fallStartMs = frameMs(sensor.getInt("fall_start_frame")),
        fallEndMs = frameMs(sensor.getInt("fall_end_frame")),
        width = width.toInt(),
        height = height.toInt(),
        camera = scene.getInt("cam_num"),
    )
}

private const val VIDEO_LABEL_DIR = "영상/"

/** `Validation/` 아래의 좌표 파일과 `labels/VL.zip`의 정답. 파일 이름(장면 ID)으로 짝짓습니다. */
class Dataset private constructor(val clips: List<Pair<File, ClipLabel>>, val npyWithoutLabel: Int, val labelWithoutNpy: Int) {
    companion object {
        /** 자료가 없으면 null */
        fun open(root: File): Dataset? {
            val npyDir = File(root, "Validation")
            val labelZip = File(root, "labels/VL.zip")
            if (!npyDir.isDirectory || !labelZip.isFile) return null

            val labels = ZipFile(labelZip).use { zip ->
                zip.entries().asSequence()
                    // 같은 장면의 센서 정답(`센서/`)과 이미지 정답(`이미지/`)도 들어 있어 영상 정답만 읽습니다.
                    .filter { !it.isDirectory && it.name.startsWith(VIDEO_LABEL_DIR) && it.name.endsWith(".json") }
                    .map { entry ->
                        entry.name.substringAfterLast('/').removeSuffix(".json") to
                            parseLabel(zip.getInputStream(entry).use { it.readBytes().toString(Charsets.UTF_8) })
                    }
                    .toList()
            }
            val byId = labels.toMap()
            check(byId.size == labels.size) { "정답 파일 이름이 겹칩니다." }
            val files = npyDir.walkTopDown().filter { it.isFile && it.extension == "npy" }.sortedBy { it.name }.toList()
            check(files.map { it.nameWithoutExtension }.toSet().size == files.size) { "좌표 파일 이름이 겹칩니다." }

            val clips = files.mapNotNull { file -> byId[file.nameWithoutExtension]?.let { file to it } }
            return Dataset(clips, files.size - clips.size, byId.size - clips.size)
        }
    }
}
