package cloud.carenoteai.detect.pages

import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import com.google.zxing.BinaryBitmap
import com.google.zxing.NotFoundException
import com.google.zxing.ReaderException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 카메라 프레임에서 QR을 찾습니다(`DT-020`). 밝기 평면(Y)만 씁니다. 한 번 읽으면 [reset] 전까지 더 넘기지 않습니다.
 * 영상과 QR 내용은 저장하지 않습니다.
 */
class QrAnalyzer(private val onText: (String) -> Unit) : ImageAnalysis.Analyzer {
    private val reader = QRCodeReader()
    private val isFound = AtomicBoolean(false)

    fun reset() {
        isFound.set(false)
    }

    override fun analyze(image: ImageProxy) {
        image.use {
            if (isFound.get()) {
                return
            }
            val plane = it.planes.first()
            val buffer = plane.buffer
            val bytes = ByteArray(buffer.remaining()).also { data -> buffer.get(data) }
            val source = PlanarYUVLuminanceSource(bytes, plane.rowStride, it.height, 0, 0, it.width, it.height, false)
            val text = try {
                reader.decode(BinaryBitmap(HybridBinarizer(source))).text
            } catch (e: NotFoundException) {
                null
            } catch (e: ReaderException) {
                null
            } finally {
                reader.reset()
            }
            if (text != null && isFound.compareAndSet(false, true)) {
                onText(text)
            }
        }
    }
}
