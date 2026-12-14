package ai.nexus.app

import android.app.Service
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView

/**
 * A small movable NEXUS badge that stays visible while a game is on screen.
 * Tapping it expands a panel with the latest status and an Analyse button that
 * asks the app to read the current frame. Nothing here acts on the game: every
 * action is a suggestion the user must confirm.
 */
class FloatingAssistantService : Service() {

    companion object {
        @Volatile
        private var instance: FloatingAssistantService? = null

        fun refresh() {
            val service = instance ?: return
            service.root?.post { service.renderStatus() }
        }
    }

    private var windowManager: WindowManager? = null
    private var root: LinearLayout? = null
    private var params: WindowManager.LayoutParams? = null
    private var panel: LinearLayout? = null
    private var statusView: TextView? = null
    private var bubble: TextView? = null

    private var expanded = false
    private var downX = 0f
    private var downY = 0f
    private var startX = 0
    private var startY = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        if (!Settings.canDrawOverlays(this)) {
            stopSelf()
            return
        }
        instance = this
        windowManager = getSystemService(WindowManager::class.java)
        buildBubble()
    }

    override fun onDestroy() {
        instance = null
        root?.let { view -> runCatching { windowManager?.removeView(view) } }
        root = null
        super.onDestroy()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    @Suppress("DEPRECATION")
    private fun overlayType(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            WindowManager.LayoutParams.TYPE_PHONE
        }

    private fun rounded(radius: Int, fill: Int, stroke: Int): GradientDrawable =
        GradientDrawable().apply {
            cornerRadius = radius.toFloat()
            setColor(fill)
            setStroke(dp(1), stroke)
        }

    private fun buildBubble() {
        val manager = windowManager ?: return

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.END
        }

        val panelView = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            setPadding(dp(14), dp(12), dp(14), dp(12))
            background = rounded(dp(16), Color.parseColor("#0B1210"), Color.parseColor("#10B981"))
        }

        val title = TextView(this).apply {
            text = getString(R.string.assistant_title)
            setTextColor(Color.parseColor("#D4AF37"))
            textSize = 12f
            setPadding(0, 0, 0, dp(6))
        }

        val status = TextView(this).apply {
            text = OverlayState.status
            setTextColor(Color.parseColor("#D7E3DE"))
            textSize = 12f
            maxLines = 5
            setPadding(0, 0, 0, dp(10))
        }

        val analyse = TextView(this).apply {
            text = getString(R.string.assistant_analyse)
            setTextColor(Color.parseColor("#04110C"))
            textSize = 13f
            gravity = Gravity.CENTER
            setPadding(dp(14), dp(9), dp(14), dp(9))
            background = rounded(dp(12), Color.parseColor("#10B981"), Color.parseColor("#10B981"))
            setOnClickListener {
                OverlayState.status = getString(R.string.assistant_reading)
                renderStatus()
                OverlayBus.trigger()
            }
        }

        val close = TextView(this).apply {
            text = getString(R.string.assistant_close)
            setTextColor(Color.parseColor("#9FB4AC"))
            textSize = 12f
            gravity = Gravity.CENTER
            setPadding(0, dp(8), 0, 0)
            setOnClickListener { stopSelf() }
        }

        panelView.addView(title)
        panelView.addView(status)
        panelView.addView(analyse)
        panelView.addView(close)

        val badge = TextView(this).apply {
            text = "N"
            setTextColor(Color.parseColor("#04110C"))
            textSize = 16f
            gravity = Gravity.CENTER
            width = dp(52)
            height = dp(52)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#D4AF37"))
                setStroke(dp(2), Color.parseColor("#10B981"))
            }
        }

        container.addView(panelView)
        container.addView(badge)

        val layoutParams = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            overlayType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = dp(10)
            y = dp(160)
        }

        badge.setOnTouchListener { _, event ->
            val current = params ?: layoutParams
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.rawX
                    downY = event.rawY
                    startX = current.x
                    startY = current.y
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    current.x = startX + (event.rawX - downX).toInt()
                    current.y = startY + (event.rawY - downY).toInt()
                    runCatching { manager.updateViewLayout(container, current) }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    val moved = kotlin.math.abs(event.rawX - downX) + kotlin.math.abs(event.rawY - downY)
                    if (moved < dp(12)) {
                        expanded = !expanded
                        panelView.visibility = if (expanded) View.VISIBLE else View.GONE
                    }
                    true
                }
                else -> false
            }
        }

        root = container
        panel = panelView
        statusView = status
        bubble = badge
        params = layoutParams

        runCatching { manager.addView(container, layoutParams) }
    }

    private fun renderStatus() {
        statusView?.text = OverlayState.status
    }
}
