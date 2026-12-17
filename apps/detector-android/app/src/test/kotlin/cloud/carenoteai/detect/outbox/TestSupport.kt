package cloud.carenoteai.detect.outbox

import cloud.carenoteai.detect.api.PendingEvent
import cloud.carenoteai.detect.judge.FallDetection
import cloud.carenoteai.detect.judge.FallFeatures
import cloud.carenoteai.detect.judge.Posture
import cloud.carenoteai.detect.judge.SkeletonFrame
import cloud.carenoteai.detect.pose.Landmark
import javax.crypto.KeyGenerator

/** 시험용 메모리 AES 키. 기기에서는 Android Keystore 키를 씁니다. */
fun memorySealer(): AesGcmSealer {
    val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    return AesGcmSealer { key }
}

/** 프레임 시계 기준 10초 클립을 가진 확정 낙상(15fps). */
fun sampleFall(): FallDetection {
    val frames = (0 until 151).map { i ->
        val posture = if (i < 120) Posture.STANDING else Posture.LYING
        SkeletonFrame(atMs = 1_000_000L + i * 66L, posture = posture, landmarks = List(33) { Landmark(0.5f, 0.5f, -1.25f, 0.9f) })
    }
    return FallDetection(
        candidateAtMs = 1_008_000L,
        confirmedAtMs = 1_040_000L,
        score = 82.0,
        features = FallFeatures(1.8, 78.0, 0.6, true, 31.0),
        clip = frames,
    )
}

const val EPOCH_OFFSET_MS = 1_781_000_000_000L
const val DEVICE_ID = "50000000-0000-4000-8000-000000000001"
/** 서버 설정 버전 모양(해시 앞 12자, 접두어 없음). #95 서버가 만듭니다. */
const val CONFIG_VERSION = "0123456789ab"

fun fallEvent(nowEpochMs: Long): PendingEvent = PendingEvent.fallDetected(sampleFall(), CONFIG_VERSION, EPOCH_OFFSET_MS, nowEpochMs)
