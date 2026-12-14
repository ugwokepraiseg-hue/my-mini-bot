package ai.nexus.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

/**
 * Native shell for NEXUS AI.
 *
 * The product UI lives in the web app; this activity supplies the two things a
 * browser cannot: Android screen capture (MediaProjection) and the floating
 * assistant overlay. Everything the UI needs is exposed through [NexusBridge].
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        webView.setBackgroundColor(BACKGROUND)
        setContentView(webView)
        configureWebView()

        FrameBus.register { dataUrl -> deliverFrame(dataUrl) }
        OverlayBus.register { captureFromOverlay() }

        requestNotificationPermission()
        loadStartUrl()
    }

    private fun configureWebView() {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            userAgentString = "$userAgentString NexusAIAndroid/1.0"
        }
        webView.webViewClient = WebViewClient()
        webView.webChromeClient = WebChromeClient()
        webView.addJavascriptInterface(NexusBridge(this), "NexusAndroid")
    }

    private fun loadStartUrl() {
        val url = BuildConfig.APP_URL.trim()
        if (url.isEmpty()) {
            // Built without a backend URL: show honest setup instructions instead
            // of a blank screen or a fake dashboard.
            webView.loadUrl("file:///android_asset/setup.html")
        } else {
            webView.loadUrl(url)
        }
    }

    /** Asked for by the floating assistant and by the web UI's capture button. */
    fun requestScreenCapture() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            requestNotificationPermission()
        }
        val manager = getSystemService(MediaProjectionManager::class.java)
        if (manager == null) {
            deliverCaptureDenied("Screen capture is not available on this device.")
            return
        }
        @Suppress("DEPRECATION")
        startActivityForResult(manager.createScreenCaptureIntent(), REQ_CAPTURE)
    }

    fun canDrawOverlays(): Boolean = Settings.canDrawOverlays(this)

    fun requestOverlay() {
        if (canDrawOverlays()) {
            startOverlay()
            return
        }
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:$packageName")
        )
        startActivity(intent)
    }

    fun startOverlay() {
        // FloatingAssistantService is a plain service (the overlay only needs to live
        // while the user is in the app or a game), so it must not be started as a
        // foreground service.
        startService(Intent(this, FloatingAssistantService::class.java))
    }

    fun stopOverlay() {
        stopService(Intent(this, FloatingAssistantService::class.java))
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_CAPTURE) return
        if (resultCode == RESULT_OK && data != null) {
            val service = Intent(this, ScreenCaptureService::class.java)
                .putExtra(ScreenCaptureService.EXTRA_RESULT_CODE, resultCode)
                .putExtra(ScreenCaptureService.EXTRA_RESULT_DATA, data)
            ContextCompat.startForegroundService(this, service)
        } else {
            deliverCaptureDenied("Screen capture was cancelled.")
        }
    }

    private fun captureFromOverlay() {
        startActivity(
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
        )
        webView.post { requestScreenCapture() }
    }

    private fun deliverFrame(dataUrl: String?) {
        val js = if (dataUrl.isNullOrEmpty()) {
            "window.nexusCaptureFailed && window.nexusCaptureFailed()"
        } else {
            "window.nexusReceiveFrame && window.nexusReceiveFrame('$dataUrl')"
        }
        webView.post { webView.evaluateJavascript(js, null) }
    }

    private fun deliverCaptureDenied(reason: String) {
        val safe = reason.replace("'", " ")
        webView.post {
            webView.evaluateJavascript(
                "window.nexusCaptureFailed && window.nexusCaptureFailed('$safe')",
                null
            )
        }
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this, Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            ActivityCompat.requestPermissions(
                this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFICATIONS
            )
        }
    }

    @Deprecated("Keeps the WebView state alive across the projection dialog.")
    override fun onBackPressed() {
        if (this::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    companion object {
        private const val REQ_CAPTURE = 4711
        private const val REQ_NOTIFICATIONS = 4712
        private const val BACKGROUND = 0xFF060908.toInt()
    }
}
