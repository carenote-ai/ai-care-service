package cloud.carenoteai.detect.pages

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.View
import androidx.core.content.ContextCompat
import cloud.carenoteai.detect.R

/**
 * 바닥 기준선을 맞추는 가로선(`DT-030`, 02 F-DEV-03). 카메라 미리 보기 위에 겹치고, 손가락으로 끌어 바닥 높이에 맞춥니다.
 * 값은 영상 높이에 대한 비율(0~1)입니다. 판정이 쓰는 관절 좌표와 같은 기준이라, 미리 보기가 잘려 보여도([FillCenterMapper]) 같은 높이를 가리킵니다.
 * 처음에는 선이 없고, 화면을 한 번 눌러야 그 자리에 생깁니다(코드에 기본 위치를 두지 않습니다).
 */
class FloorLineView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : View(context, attrs) {

    private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = ContextCompat.getColor(context, R.color.floor_line)
        strokeWidth = resources.getDimension(R.dimen.floor_line_width)
        style = Paint.Style.STROKE
    }

    private var imageWidth = 0
    private var imageHeight = 0

    /** 선의 위치(영상 높이에 대한 비율). 아직 지정하지 않았으면 `null` */
    var ratio: Float? = null
        private set

    /** 선을 옮겼을 때 부릅니다. 저장 버튼을 켜는 데 씁니다. */
    var onChanged: ((Float) -> Unit)? = null

    /** 영상 크기를 알려 줍니다. 처음 스켈레톤 프레임이 올 때 정해지고, 그 전에는 선을 옮길 수 없습니다. */
    fun setImageSize(width: Int, height: Int) {
        imageWidth = width
        imageHeight = height
    }

    /** 이미 저장된 값을 보여 줍니다. 사용자가 아직 건드리지 않았을 때만 씁니다. */
    fun showSaved(value: Float) {
        if (ratio == null) {
            ratio = value
            invalidate()
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (imageWidth <= 0 || imageHeight <= 0) return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> {
                // 화면이 스크롤되는 중에도 끄는 동안은 선만 움직입니다.
                parent?.requestDisallowInterceptTouchEvent(true)
                val value = FillCenterMapper(imageWidth, imageHeight, width, height).normalizedY(event.y)
                ratio = value
                onChanged?.invoke(value)
                invalidate()
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> parent?.requestDisallowInterceptTouchEvent(false)
        }
        return true
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val value = ratio ?: return
        if (imageWidth <= 0 || imageHeight <= 0) {
            // 영상 크기를 모를 때는 화면 높이에 대한 비율로 그립니다(저장된 값을 먼저 보여 줄 때).
            canvas.drawLine(0f, value * height, width.toFloat(), value * height, linePaint)
            return
        }
        val y = FillCenterMapper(imageWidth, imageHeight, width, height).y(value)
        canvas.drawLine(0f, y, width.toFloat(), y, linePaint)
    }
}
