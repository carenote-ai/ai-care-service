package cloud.carenoteai.detect.shadow

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import java.io.File
import java.nio.FloatBuffer
import kotlin.math.exp

/** 섀도 낙상 모델 하나를 돌립니다(이슈 #596 할 일 4번). 시험에서는 가짜로 바꿉니다. */
interface ShadowModelRunner : AutoCloseable {
    /** [features](길이 frames*110, [ShadowFeatures.extract])를 넣어 모델 출력 `fall_logit`(로짓)을 돌려줍니다. 실패하면 예외를 던집니다. */
    fun fallLogit(features: FloatArray, frames: Int): Float

    companion object {
        /** 로짓을 0~1 점수로 바꿉니다. 기준 0.58은 이 값에 대한 것입니다(#805, `train_edge_models.py`). */
        fun sigmoid(logit: Float): Double = 1.0 / (1.0 + exp(-logit.toDouble()))
    }
}

/**
 * ONNX Runtime(Android)으로 받아 둔 모델 파일(`ShadowModelStore.currentFile()`, #651)을 엽니다. 입력 `[1, 45, 110]` float32, 출력 `fall_logit`.
 * 판정 스레드가 아니라 섀도 전용 스레드([ShadowScorer])에서만 만들고 부릅니다. 파일 경로·내용은 로그에 남기지 않습니다.
 */
class OnnxShadowModelRunner(file: File) : ShadowModelRunner {
    private val env = OrtEnvironment.getEnvironment()
    private val session: OrtSession = OrtSession.SessionOptions().use { options ->
        // 판정·자세 추정과 CPU를 나눠 쓰므로 스레드 하나로 돌립니다(발열·판정 지연을 줄이기 위함).
        options.setIntraOpNumThreads(1)
        options.setInterOpNumThreads(1)
        env.createSession(file.absolutePath, options)
    }
    private val inputName = session.inputNames.first()

    override fun fallLogit(features: FloatArray, frames: Int): Float {
        val shape = longArrayOf(1, frames.toLong(), ShadowFeatures.FEATURE_DIM.toLong())
        OnnxTensor.createTensor(env, FloatBuffer.wrap(features), shape).use { input ->
            session.run(mapOf(inputName to input)).use { result ->
                val output = result.get(FALL_OUTPUT).orElse(null) ?: result.get(0)
                return when (val value = output.value) {
                    is FloatArray -> value[0]
                    is Array<*> -> (value[0] as FloatArray)[0]
                    is Float -> value
                    else -> throw IllegalStateException("섀도 모델 출력 형식이 다릅니다.")
                }
            }
        }
    }

    override fun close() = session.close()

    private companion object {
        /** 학습 코드 `edge_models.py`의 출력 이름 */
        const val FALL_OUTPUT = "fall_logit"
    }
}
