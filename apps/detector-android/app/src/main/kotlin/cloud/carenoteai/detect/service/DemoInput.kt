package cloud.carenoteai.detect.service

import android.graphics.Bitmap
import cloud.carenoteai.detect.judge.Posture

/**
 * 시연용 영상 입력(03 F-DET-08, 05장 `DT-090`, 이슈 #162)과 감지 서비스를 잇는 자리입니다(메모리에만 둠).
 *
 * - 영상을 읽어 프레임을 넣는 쪽과 `DT-090` 화면은 debug 빌드(`src/debug`)에만 있습니다. 운영(release) 빌드에는 넣는 쪽이 없어
 *   [isActive]가 늘 거짓이고 카메라 입력만 씁니다(보안 SR-21, 풀스택 결정 2026-12-04).
 * - 넣은 프레임은 카메라 프레임과 같은 [cloud.carenoteai.detect.pose.PoseAnalyzer]로 들어가 판정·전송·체인을 그대로 탑니다.
 *   데모용 판정·전송 코드를 따로 두지 않습니다(이슈 #162 하지 말 것).
 * - 테스트 표시는 서버가 "데모 모드 허용"(`device.isDemoModeAllowed`)으로 붙입니다. 앱은 테스트 값을 보내지 않습니다(보안 SR-20).
 * - [isAllowed]는 서버 설정의 "데모 모드 허용"입니다. 꺼지면 데모를 바로 멈추고 카메라로 돌아갑니다(F-DET-08 5번).
 * - 데모 중에는 `DT-040`이 "시연 모드"를 크게 보입니다([onChangedListener]).
 */
object DemoInput {
    /** 서버 설정의 "데모 모드 허용". 설정을 받기 전이면 거짓입니다. */
    @Volatile
    var isAllowed: Boolean = false
        private set

    /** 영상 프레임을 넣는 중인지. 참인 동안 카메라 프레임은 판정에 넣지 않습니다. */
    @Volatile
    var isActive: Boolean = false
        private set

    /**
     * 감지 서비스가 붙이는 입력구. 넣은 프레임을 카메라와 같은 분석기로 보냅니다. 감지 서비스가 돌지 않거나 카메라 분석기가 없으면 `null`입니다.
     * 참을 돌려주면 받아서 분석 줄에 넣은 것이고, 거짓이면 앞 프레임을 아직 처리 중이라 버린 것입니다.
     */
    @Volatile
    internal var frameSink: ((Bitmap) -> Boolean)? = null

    /** 지금 추론 fps(발열 단계 포함). 영상 쪽이 이 간격으로 프레임을 꺼냅니다. 감지 서비스가 둡니다. 모르면 `null` */
    @Volatile
    var inferenceFps: Int? = null
        internal set

    /** 영상 쪽이 둡니다. 허용이 꺼지거나 감지 서비스가 멈춰 데모를 끝낼 때 불립니다(영상 읽기 멈춤). */
    @Volatile
    var onStopRequested: (() -> Unit)? = null

    /** `DT-040`·`DT-090`이 둡니다. 데모 시작·멈춤, 판정 상태가 바뀔 때 아무 스레드에서나 불립니다. */
    @Volatile
    var onChangedListener: (() -> Unit)? = null

    /** 데모 중 마지막으로 판정한 자세. `DT-090`의 "현재 판정 상태"에 씁니다. */
    @Volatile
    var lastPosture: Posture? = null
        private set

    /** 데모 중 마지막으로 확정한 낙상의 의심 점수. 아직 없으면 `null` */
    @Volatile
    var lastFallScore: Double? = null
        private set

    /** 데모를 시작합니다. 허용되지 않았거나 감지 서비스의 분석기가 없으면 시작하지 않고 거짓입니다. */
    @Synchronized
    fun start(): Boolean {
        if (!isAllowed || frameSink == null) return false
        lastPosture = null
        lastFallScore = null
        isActive = true
        onChangedListener?.invoke()
        return true
    }

    /** 영상 프레임 하나를 넣습니다. 데모 중이 아니거나 분석기가 없으면 버리고 거짓입니다. */
    fun offer(bitmap: Bitmap): Boolean {
        if (!isActive) return false
        val sink = frameSink ?: return false
        return sink(bitmap)
    }

    /** 데모를 끝내고 카메라 입력으로 돌아갑니다. 이미 끝났으면 아무것도 하지 않습니다. */
    fun stop() {
        synchronized(this) {
            if (!isActive) return
            isActive = false
        }
        onStopRequested?.invoke()
        onChangedListener?.invoke()
    }

    /** 감지 서비스가 받은 설정마다 부릅니다(같은 버전이어도). 허용이 꺼지면 데모를 멈춥니다. */
    internal fun onAllowedChanged(allowed: Boolean) {
        isAllowed = allowed
        if (!allowed) stop()
    }

    /** 감지 서비스가 멈출 때 부릅니다. 입력구를 떼고 데모를 멈춥니다. */
    internal fun onServiceStopped() {
        frameSink = null
        inferenceFps = null
        stop()
    }

    internal fun onJudged(posture: Posture?) {
        if (!isActive) return
        if (posture != lastPosture) {
            lastPosture = posture
            onChangedListener?.invoke()
        }
    }

    internal fun onFall(score: Double?) {
        if (!isActive) return
        lastFallScore = score
        onChangedListener?.invoke()
    }
}
