package cloud.carenoteai.detect.pages

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.util.AttributeSet
import android.view.View
import androidx.core.content.ContextCompat
import cloud.carenoteai.detect.R
import cloud.carenoteai.detect.pose.PoseFrame
import com.google.mediapipe.tasks.vision.poselandmarker.PoseLandmarker

/**
 * 관절 좌표(스켈레톤)를 그립니다. 설치 확인 화면(`DT-030`)은 카메라 미리 보기 위에 겹치고,
 * 감지 화면(`DT-040`)의 스켈레톤 보기(#661)는 검은 배경 위에 관절 선만 그립니다(영상 없음).
 */
class SkeletonOverlayView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : View(context, attrs) {

    private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = ContextCompat.getColor(context, R.color.skeleton_line)
        strokeWidth = resources.getDimension(R.dimen.skeleton_line_width)
        style = Paint.Style.STROKE
    }
    private val pointPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = ContextCompat.getColor(context, R.color.skeleton_point)
        style = Paint.Style.FILL
    }
    private val pointRadius = resources.getDimension(R.dimen.skeleton_point_radius)
    private val normalLineColor = ContextCompat.getColor(context, R.color.skeleton_line)
    private val fallLineColor = ContextCompat.getColor(context, R.color.skeleton_line_fall)
    private val normalPointColor = ContextCompat.getColor(context, R.color.skeleton_point)

    /** 낙상 감지 표시 중에는 선과 점을 빨강으로 그립니다(`DT-040`). 끄면 원래 색으로 돌아갑니다. */
    fun setFallAlert(isOn: Boolean) {
        val lineColor = if (isOn) fallLineColor else normalLineColor
        val pointColor = if (isOn) fallLineColor else normalPointColor
        if (linePaint.color != lineColor || pointPaint.color != pointColor) {
            linePaint.color = lineColor
            pointPaint.color = pointColor
            invalidate()
        }
    }

    private val footLinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = ContextCompat.getColor(context, R.color.skeleton_foot_line)
        strokeWidth = resources.getDimension(R.dimen.skeleton_line_width)
        style = Paint.Style.STROKE
    }

    /** 하강을 재는 발 기준선의 세로 위치(영상 높이에 대한 비율). null이면 그리지 않습니다. */
    var footLineY: Float? = null

    @Volatile
    private var frame: PoseFrame? = null

    /** 전면 카메라 좌표를 거울처럼 좌우로 뒤집어 그립니다. 화면에만 쓰고 좌표는 바꾸지 않습니다. */
    var isMirrored: Boolean = false
        set(value) {
            if (field != value) {
                field = value
                invalidate()
            }
        }

    fun setPose(pose: PoseFrame) {
        frame = pose
        invalidate()
    }

    /** 그리던 관절을 지웁니다. */
    fun clear() {
        frame = null
        footLineY = null
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val pose = frame ?: return
        if (pose.landmarks.isEmpty() || pose.imageWidth <= 0 || pose.imageHeight <= 0) {
            return
        }
        val mapper = FillCenterMapper(pose.imageWidth, pose.imageHeight, width, height, isMirrored)
        footLineY?.let { canvas.drawLine(0f, mapper.y(it), width.toFloat(), mapper.y(it), footLinePaint) }
        for (connection in PoseLandmarker.POSE_LANDMARKS) {
            val start = pose.landmarks.getOrNull(connection.start()) ?: continue
            val end = pose.landmarks.getOrNull(connection.end()) ?: continue
            canvas.drawLine(mapper.x(start.x), mapper.y(start.y), mapper.x(end.x), mapper.y(end.y), linePaint)
        }
        for (point in pose.landmarks) {
            canvas.drawCircle(mapper.x(point.x), mapper.y(point.y), pointRadius, pointPaint)
        }
    }
}
