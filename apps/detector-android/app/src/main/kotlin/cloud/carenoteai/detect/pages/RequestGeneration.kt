package cloud.carenoteai.detect.pages

/**
 * 화면이 보이는 동안 낸 요청의 결과만 받게 합니다(화면 스레드에서만 씀).
 * 화면이 보일 때([next])와 가려질 때([invalidate]) 세대를 올리므로, 가려진 뒤 도착한 지난 결과는 [isCurrent]가 거짓입니다.
 */
class RequestGeneration {
    private var current = 0

    /** 새 세대를 시작하고 그 번호를 돌려줍니다. 요청과 재시도는 이 번호를 들고 다닙니다. */
    fun next(): Int = ++current

    /** 지금까지 낸 요청의 결과를 모두 버리게 합니다. */
    fun invalidate() {
        current++
    }

    fun isCurrent(generation: Int): Boolean = generation == current
}
