package cloud.carenoteai.detect.measure

import cloud.carenoteai.detect.config.DetectionRules
import cloud.carenoteai.detect.config.DeviceConfig
import cloud.carenoteai.detect.judge.Doll
import cloud.carenoteai.detect.judge.PoseJoint
import cloud.carenoteai.detect.judge.TEST_RULES
import cloud.carenoteai.detect.judge.scene
import cloud.carenoteai.detect.pose.PoseFrame
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** 시험에 쓰는 좌표는 모두 합성입니다. 실제 자료는 `FALL_POSE_DATA_DIR`이 있을 때만 읽습니다. */
class RuleMeasureTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val joints = PoseJoint.entries.size

    /** numpy가 쓰는 것과 같은 머리글의 `.npy` */
    private fun npy(frames: Int, value: (frame: Int, joint: Int, channel: Int) -> Float): ByteArray {
        val dict = "{'descr': '<f4', 'fortran_order': False, 'shape': ($frames, $joints, $CHANNELS), }"
        val prefix = 10
        val header = dict + " ".repeat(64 - (prefix + dict.length + 1) % 64) + "\n"
        val buffer = ByteBuffer.allocate(prefix + header.length + frames * joints * CHANNELS * Float.SIZE_BYTES).order(ByteOrder.LITTLE_ENDIAN)
        buffer.put(0x93.toByte()).put("NUMPY".toByteArray()).put(1).put(0).putShort(header.length.toShort()).put(header.toByteArray())
        for (f in 0 until frames) for (j in 0 until joints) for (c in 0 until CHANNELS) buffer.putFloat(value(f, j, c))
        return buffer.array()
    }

    /** 60fps 합성 좌표를 `.npy`로. z에는 판정에 쓰이면 안 되는 큰 값을 넣습니다. */
    private fun npyOf(frames: List<PoseFrame>): ByteArray = npy(frames.size) { f, j, c ->
        val point = frames[f].landmarks.getOrNull(j) ?: return@npy 0f
        when (c) {
            0 -> point.x
            1 -> point.y
            2 -> 99f
            else -> point.confidence
        }
    }

    @Test
    fun `600, 601, 602프레임이 15fps 좌표 묶음이 되고 z가 빠진다`() {
        mapOf(600 to 150, 601 to 151, 602 to 151).forEach { (count, expected) ->
            val array = readNpy(npy(count) { f, j, c -> f * 1000f + j * 10f + c })
            val frames = toPoseFrames(array, 15, 3840, 2160)
            assertEquals("$count 프레임", expected, frames.size)
            assertEquals(listOf(0L, 67L, 133L, 200L), frames.take(4).map { it.timestampMs })
            val point = frames[1].landmarks[2]
            assertEquals(listOf(4020f, 4021f, 4023f), listOf(point.x, point.y, point.confidence))
            assertTrue(frames.all { it.landmarks.size == joints && it.imageWidth == 3840 && it.imageHeight == 2160 })
        }
    }

    @Test
    fun `모두 0인 프레임은 사람 없음이 되고, 일부만 0이거나 화면 밖인 좌표는 그대로 둔다`() {
        val array = readNpy(
            npy(12) { f, j, c ->
                when {
                    f == 4 -> 0f
                    f == 8 && j == 0 && c == 0 -> -0.25f
                    f == 8 -> 0f
                    else -> 0.5f
                }
            },
        )
        val frames = toPoseFrames(array, 15, 1280, 720)
        assertEquals(joints, frames[0].landmarks.size)
        assertEquals(emptyList<Any>(), frames[1].landmarks)
        assertEquals(-0.25f, frames[2].landmarks[0].x)
    }

    @Test
    fun `정답에서 낙상 종류와 구간을 읽는다`() {
        val fall = parseLabel(label(isFall = true, category = "측면낙상", start = 120, end = 180))
        assertEquals(ClipLabel(FallKind.SIDE, 2000, 3000, 3840, 2160, 3), fall)
        assertEquals(null, parseLabel(label(isFall = false, category = "비낙상", start = 0, end = 0)).kind)
    }

    private fun label(isFall: Boolean, category: String, start: Int, end: Int) = """
        {"metadata": {"scene_res": "3840 X 2160"},
         "scene_info": {"cam_num": 3, "scene_IsFall": "${if (isFall) "낙상" else "비낙상"}", "scene_cat_name": "$category"},
         "sensordata": {"fall_start_frame": $start, "fall_end_frame": $end}}
    """.trimIndent()

    private fun syntheticDataset(): File {
        val root = folder.newFolder()
        val npyDir = File(root, "Validation/a").apply { mkdirs() }
        // 3초 서 있다가 0.6초에 넘어져 누워 있음 / 3초 서 있다가 앉음
        val fall = scene(SOURCE_FPS.toDouble()) { hold(Doll.STANDING, 3.0); move(Doll.FLOOR, 0.6); hold(Doll.FLOOR, 6.4) }
        val sit = scene(SOURCE_FPS.toDouble()) { hold(Doll.STANDING, 3.0); move(Doll.CHAIR, 0.8); hold(Doll.CHAIR, 6.2) }
        File(npyDir, "fall.npy").writeBytes(npyOf(fall))
        File(npyDir, "sit.npy").writeBytes(npyOf(sit))
        File(npyDir, "unlabeled.npy").writeBytes(npyOf(sit))
        File(root, "labels").mkdirs()
        ZipOutputStream(File(root, "labels/VL.zip").outputStream()).use { zip ->
            fun put(name: String, json: String) {
                zip.putNextEntry(ZipEntry(name))
                zip.write(json.replace("3840 X 2160", "1280 X 720").toByteArray())
                zip.closeEntry()
            }
            put("영상/a/fall.json", label(isFall = true, category = "전면낙상", start = 180, end = 216))
            put("영상/a/sit.json", label(isFall = false, category = "비낙상", start = 0, end = 0))
            // 센서 정답은 같은 이름이어도 읽지 않습니다.
            put("센서/a/sit.json", "{}")
        }
        return root
    }

    @Test
    fun `앱의 판정이 낸 후보를 세고, 두 번 돌린 집계가 같다`() {
        val dataset = checkNotNull(Dataset.open(syntheticDataset()))
        assertEquals(1, dataset.npyWithoutLabel)
        assertEquals(0, dataset.labelWithoutNpy)

        val results = measureDataset(TEST_RULES, 15, dataset)
        val (fall, sit) = results.sortedBy { it.label.kind == null }
        assertTrue("$fall", fall.isCandidate && fall.candidateTimesMs.first() in 3000L..4600L)
        assertEquals(67.0, fall.candidateScore!!, 0.0)
        assertTrue("$sit", !sit.isCandidate && sit.candidateScore == null)
        assertEquals(summarize(TEST_RULES, results), summarize(TEST_RULES, measureDataset(TEST_RULES, 15, dataset)))
    }

    @Test
    fun `자료가 없으면 null`() = assertEquals(null, Dataset.open(folder.newFolder()))

    /**
     * 실제 자료 측정. `FALL_POSE_DATA_DIR`(`Validation/`과 `labels/VL.zip`이 있는 폴더)이 없으면 건너뜁니다.
     * 기준값과 추론 fps는 config/detection.yaml common + `profiles.operation`에서 만든 시험용 감지 값(서버 응답 `detection`과 같은 모양)을 앱과 같은 코드로 읽습니다.
     * 집계만 `app/build/rule-measure/summary.md`에 씁니다.
     * `FALL_MEASURE_CONFIG`에 같은 형식(`{ "detection": { ... } }`)의 JSON 파일을 주면 그 값으로 잽니다(기준값을 바꿔 견줄 때. 저장소의 config/는 그대로).
     */
    @Test
    fun `검증 클립 전체를 앱의 판정으로 잰다`() {
        val root = System.getenv("FALL_POSE_DATA_DIR").orEmpty()
        assumeTrue("FALL_POSE_DATA_DIR이 없어 건너뜁니다.", root.isNotBlank())
        val dataset = Dataset.open(File(root))
        assumeTrue("자료 폴더에 Validation/ 또는 labels/VL.zip이 없어 건너뜁니다.", dataset != null)
        checkNotNull(dataset)

        val configPath = System.getenv("FALL_MEASURE_CONFIG").orEmpty().ifBlank { System.getProperty("detector.yamlDetectionPath")!! }
        val detection = JSONObject(File(configPath).readText()).getJSONObject("detection")
        val rules = DetectionRules.fromDetection(detection)
        val fps = DeviceConfig.fromDetection(detection).inferenceFps

        val first = summarize(rules, measureDataset(rules, fps, dataset))
        val second = summarize(rules, measureDataset(rules, fps, dataset))
        assertEquals("같은 입력으로 두 번 돌린 집계가 다릅니다.", first, second)

        val head = "추론 fps $fps · 돌린 클립 ${dataset.clips.size} · " +
            "정답 없는 좌표 ${dataset.npyWithoutLabel} · 좌표 없는 정답 ${dataset.labelWithoutNpy}\n\n"
        File("build/rule-measure").apply { mkdirs() }.resolve("summary.md").writeText(head + first)
    }
}
