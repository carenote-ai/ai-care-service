package cloud.carenoteai.detect.heartbeat

/**
 * 기기 온도에 따라 추론 fps를 단계적으로 낮추고 되돌립니다(02 F-DEV-04, 이슈 #118 할 일 4번).
 * - 온도가 [highTempC] 이상이면 한 번 볼 때마다 한 단계씩 낮춥니다: [baseFps] → [steps]의 첫 값 → 다음 값 …(예: 15 → 10 → 5). 마지막 단계에서 멈춥니다.
 * - 온도가 [highTempC]보다 낮으면 한 번 볼 때마다 한 단계씩 되돌립니다(5 → 10 → 15). 한꺼번에 올리지 않아 다시 뜨거워지는 것을 늦춥니다.
 * - 온도를 읽지 못하면(`null`) 단계를 그대로 둡니다.
 * 기준 온도는 서버 경고(`HIGH_TEMPERATURE`, "이상")와 같게 봅니다. 숫자는 모두 서버 설정에서 받습니다([update]).
 * 감지 서비스가 heartbeat 주기마다 [evaluate]를 부르고, 새 설정을 받으면 화면 스레드에서 [update]를 불러 잠급니다.
 */
class ThermalThrottle(baseFps: Int, steps: List<Int>, highTempC: Int) {
    private var baseFps = baseFps
    private var steps = steps
    private var highTempC = highTempC

    /** 0이면 [baseFps], n이면 [steps]의 n번째 값(1부터) */
    @get:Synchronized
    var level: Int = 0
        private set

    /** 지금 단계의 추론 fps. 단계 값이 [baseFps]보다 크면 [baseFps]를 씁니다(낮추기만 함). */
    val fps: Int
        @Synchronized get() = if (level == 0) baseFps else minOf(baseFps, steps[level - 1])

    /** 마지막 단계(`steps`의 끝)까지 내려간 상태. 감지 앱은 이때를 "자세 분석이 느려짐"으로 보고 영상 송출을 멈춥니다(03 F-DET-07, #1017). */
    val isAtLowestStep: Boolean
        @Synchronized get() = level == steps.size

    /** 새 설정을 받으면 값을 바꿉니다. 단계 수가 줄었으면 마지막 단계로 맞춥니다. */
    @Synchronized
    fun update(baseFps: Int, steps: List<Int>, highTempC: Int) {
        this.baseFps = baseFps
        this.steps = steps
        this.highTempC = highTempC
        level = level.coerceAtMost(steps.size)
    }

    /** 온도를 보고 단계를 바꿉니다. 바뀐 뒤의 fps를 돌려줍니다. */
    @Synchronized
    fun evaluate(temperatureC: Double?): Int {
        if (temperatureC != null) {
            level = if (temperatureC >= highTempC) (level + 1).coerceAtMost(steps.size) else (level - 1).coerceAtLeast(0)
        }
        return fps
    }
}
