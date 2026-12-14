package cloud.carenoteai.detect.pages

import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** 네 방향 패딩(px) */
data class Edges(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    operator fun plus(other: Edges) = Edges(left + other.left, top + other.top, right + other.right, bottom + other.bottom)
}

/**
 * 감지 앱 네 화면(`DT-010`~`DT-040`)이 공통으로 부릅니다(이슈 #661). `setContentView` 다음에 부르며, 레이아웃의 맨 바깥 뷰에 패딩을 더합니다.
 *
 * targetSdk 35 이상은 Android 15부터 edge-to-edge가 강제되어, 인셋을 받지 않으면 내용이 상태 표시줄·내비게이션 바 밑으로 들어가
 * 맨 아래 버튼이 가립니다. 모든 Android 버전에서 같게 edge-to-edge로 두고, 루트 뷰의 패딩에 시스템 바와 화면 구멍(카메라 컷아웃) 인셋을 더합니다.
 * 루트가 `ScrollView`면 스크롤 영역이 내비게이션 바 위에서 끝나 맨 아래 요소까지 스크롤됩니다.
 *
 * @param isDarkBackground 어두운 배경(`DT-040`)이면 시스템 바 아이콘을 밝게, 아니면 어둡게 둡니다.
 */
fun ComponentActivity.fitSystemBars(isDarkBackground: Boolean) {
    val root: View = findViewById<ViewGroup>(android.R.id.content).getChildAt(0)
    val style = if (isDarkBackground) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
    enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
    val base = Edges(root.paddingLeft, root.paddingTop, root.paddingRight, root.paddingBottom)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
        val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        val padding = base + Edges(bars.left, bars.top, bars.right, bars.bottom)
        view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
        WindowInsetsCompat.CONSUMED
    }
}
