package ai.nexus.app

import android.webkit.JavascriptInterface

/**
 * Carries one captured frame (or a failure) from [ScreenCaptureService] back to
 * the web UI. Single process, single listener: the activity owns the WebView.
 */
object FrameBus {
    @Volatile
    private var listener: ((String?) -> Unit)? = null

    fun register(callback: (String?) -> Unit) {
        listener = callback
    }

    fun deliver(dataUrl: String?) {
        listener?.invoke(dataUrl)
    }
}

/** Lets the floating bubble ask the activity to run an analysis. */
object OverlayBus {
    @Volatile
    private var listener: (() -> Unit)? = null

    fun register(callback: () -> Unit) {
        listener = callback
    }

    fun trigger() {
        listener?.invoke()
    }
}

/** Latest status line the web UI wants the floating panel to display. */
object OverlayState {
    @Volatile
    var status: String = "Ready. Tap Analyse to read the current screen."
}

/**
 * The JavaScript surface exposed to the web UI as `window.NexusAndroid`.
 * Every method is a thin, explicit capability: nothing here touches game
 * internals, injects input, or places bets.
 */
class NexusBridge(private val activity: MainActivity) {

    @JavascriptInterface
    fun isAndroidApp(): Boolean = true

    @JavascriptInterface
    fun appVersion(): String = BuildConfig.VERSION_NAME

    @JavascriptInterface
    fun startScreenCapture() {
        activity.runOnUiThread { activity.requestScreenCapture() }
    }

    @JavascriptInterface
    fun requestScreenCapture() {
        startScreenCapture()
    }

    @JavascriptInterface
    fun showFloatingAssistant() {
        activity.runOnUiThread { activity.requestOverlay() }
    }

    @JavascriptInterface
    fun hideFloatingAssistant() {
        activity.runOnUiThread { activity.stopOverlay() }
    }

    @JavascriptInterface
    fun hasOverlayPermission(): Boolean = activity.canDrawOverlays()

    @JavascriptInterface
    fun setAssistantStatus(text: String?) {
        OverlayState.status = (text ?: "").take(180)
        FloatingAssistantService.refresh()
    }
}
