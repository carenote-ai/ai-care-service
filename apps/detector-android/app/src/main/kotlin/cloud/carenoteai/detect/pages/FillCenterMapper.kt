package cloud.carenoteai.detect.pages

/**
 * 정규화 좌표(0~1)를 `PreviewView`의 FILL_CENTER(가운데 맞춰 꽉 채움) 화면 좌표로 바꿉니다.
 * 영상과 화면의 비율이 다르면 영상이 잘리므로, 큰 쪽 배율을 쓰고 잘린 만큼 옮깁니다.
 */
class FillCenterMapper(imageWidth: Int, imageHeight: Int, viewWidth: Int, viewHeight: Int) {
    private val scale: Float = maxOf(viewWidth.toFloat() / imageWidth, viewHeight.toFloat() / imageHeight)
    private val scaledWidth = imageWidth * scale
    private val scaledHeight = imageHeight * scale
    private val offsetX = (viewWidth - scaledWidth) / 2 // 숫자 허용: 가운데 맞춤
    private val offsetY = (viewHeight - scaledHeight) / 2 // 숫자 허용: 가운데 맞춤

    fun x(normalizedX: Float): Float = normalizedX * scaledWidth + offsetX

    fun y(normalizedY: Float): Float = normalizedY * scaledHeight + offsetY
}
