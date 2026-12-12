package cloud.carenoteai.detect.pages

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.Button
import androidx.activity.ComponentActivity
import cloud.carenoteai.detect.BuildConfig
import cloud.carenoteai.detect.R

/**
 * `DT-020` QR 등록 자리. QR을 찍어 등록 코드를 기기 토큰으로 바꾸는 부분(`POST /devices`)은 요청·응답 계약 PR이 병합된 뒤 붙입니다.
 * 그 전에는 개발 빌드에서만 등록 없이 설치 확인 화면을 열 수 있습니다(설치 확인·상시 구동을 에뮬레이터에서 보려는 것).
 */
class DT020RegisterActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_dt020)
        val devButton = findViewById<Button>(R.id.button_dev_skip_register)
        if (BuildConfig.DEBUG) {
            devButton.setOnClickListener {
                InstallTargetHolder.current = null
                startActivity(Intent(this, DT030InstallCheckActivity::class.java))
            }
        } else {
            devButton.visibility = View.GONE
        }
    }
}
