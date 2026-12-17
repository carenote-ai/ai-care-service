package cloud.carenoteai.detect.heartbeat

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager

/** 배터리 잔량(%), 충전 여부, 기기 온도(℃, 배터리 온도). 온도를 읽지 못하면 `null`입니다. */
data class DeviceVitals(val batteryPct: Int, val isCharging: Boolean, val temperatureC: Double?) {
    companion object {
        private const val PERCENT = 100 // 숫자 허용: 백분율
        private const val TENTHS = 10.0 // 숫자 허용: 배터리 온도는 0.1℃ 단위 정수(Android BatteryManager)

        /**
         * 시스템의 마지막 배터리 방송(고정 방송)에서 읽습니다. 수신기를 등록하지 않습니다.
         * 잔량을 읽지 못하면 `BatteryManager`의 잔량 속성을 쓰고, 그것도 없으면 0으로 둡니다(contracts `batteryPct`는 비울 수 없음, PR 본문).
         */
        fun read(context: Context): DeviceVitals {
            val intent: Intent? = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
            val pct = if (level >= 0 && scale > 0) {
                level * PERCENT / scale
            } else {
                context.getSystemService(BatteryManager::class.java)?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: 0
            }
            val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
            val plugged = intent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
            val isCharging = plugged != 0 || status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
            val temperature = intent?.takeIf { it.hasExtra(BatteryManager.EXTRA_TEMPERATURE) }
                ?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0)
                ?.let { it / TENTHS }
            return DeviceVitals(pct.coerceIn(0, PERCENT), isCharging, temperature)
        }
    }
}
