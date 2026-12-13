package cloud.carenoteai.detect.judge

import java.math.BigDecimal
import java.math.RoundingMode
import java.util.concurrent.TimeUnit

internal val MS_PER_SEC: Double = TimeUnit.SECONDS.toMillis(1).toDouble()

internal fun secToMs(sec: Double): Long = Math.round(sec * MS_PER_SEC)

/**
 * 서버로 보내는 특징값의 자릿수(소수 둘째 자리). 담당자 화면이 값을 그대로 보여 줍니다.
 * 판정도 이 반올림한 값으로만 해서, 서버가 받은 값으로 다시 계산한 점수와 늘 같게 합니다.
 */
internal fun roundFeature(value: Double): Double = round(value, 2) // 숫자 허용: 표시 자릿수

/** 서버로 보내는 좌표의 자릿수. 시뮬레이터(`tools/device-simulator`)와 같습니다. */
internal fun roundCoordinate(value: Double): Double = round(value, 4) // 숫자 허용: 표시 자릿수

private fun round(value: Double, scale: Int): Double = BigDecimal.valueOf(value).setScale(scale, RoundingMode.HALF_UP).toDouble()
