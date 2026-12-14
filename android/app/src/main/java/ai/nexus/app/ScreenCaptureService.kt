package ai.nexus.app

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import java.io.ByteArrayOutputStream

/**
 * Captures exactly one frame of the current screen and hands it to the web UI.
 *
 * Deliberately single-shot: MediaProjection is started, one frame is read, the
 * projection is stopped. No continuous recording, no background monitoring.
 */
class ScreenCaptureService : Service() {

    companion object {
        const val EXTRA_RESULT_CODE = "nexus.resultCode"
        const val EXTRA_RESULT_DATA = "nexus.resultData"

        private const val CHANNEL_ID = "nexus_capture"
        private const val NOTIFICATION_ID = 4711
        private const val MAX_WIDTH = 1280
        private const val JPEG_QUALITY = 82
    }

    private var projection: MediaProjection? = null
    private var imageReader: ImageReader? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var thread: HandlerThread? = null
    private var handler: Handler? = null

    @Volatile
    private var delivered = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannel()
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type)

        val resultCode = intent?.getIntExtra(EXTRA_RESULT_CODE, 0) ?: 0
        @Suppress("DEPRECATION")
        val resultData = intent?.getParcelableExtra<Intent>(EXTRA_RESULT_DATA)

        if (resultCode == 0 || resultData == null) {
            finish(null)
            return START_NOT_STICKY
        }

        startCapture(resultCode, resultData)
        return START_NOT_STICKY
    }

    private fun startCapture(resultCode: Int, resultData: Intent) {
        val manager = getSystemService(MediaProjectionManager::class.java)
        val mediaProjection = manager?.getMediaProjection(resultCode, resultData)
        if (mediaProjection == null) {
            finish(null)
            return
        }
        projection = mediaProjection

        val captureThread = HandlerThread("nexus-capture").also { it.start() }
        thread = captureThread
        val captureHandler = Handler(captureThread.looper)
        handler = captureHandler

        // Android 14+ requires a registered callback before createVirtualDisplay.
        mediaProjection.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                finish(null)
            }
        }, captureHandler)

        val metrics = resources.displayMetrics
        val width = metrics.widthPixels.coerceAtLeast(1)
        val height = metrics.heightPixels.coerceAtLeast(1)
        val density = metrics.densityDpi

        val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
        imageReader = reader

        virtualDisplay = mediaProjection.createVirtualDisplay(
            "nexus-single-frame",
            width,
            height,
            density,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            reader.surface,
            null,
            captureHandler
        )

        reader.setOnImageAvailableListener({ source ->
            if (delivered) return@setOnImageAvailableListener
            val image = runCatching { source.acquireLatestImage() }.getOrNull()
            if (image == null) return@setOnImageAvailableListener
            delivered = true
            val dataUrl = runCatching { imageToDataUrl(image, width, height) }.getOrNull()
            image.close()
            finish(dataUrl)
        }, captureHandler)
    }

    private fun imageToDataUrl(image: Image, width: Int, height: Int): String {
        val plane = image.planes[0]
        val pixelStride = plane.pixelStride
        val rowStride = plane.rowStride
        val rowPadding = rowStride - pixelStride * width

        val padded = Bitmap.createBitmap(
            width + rowPadding / pixelStride.coerceAtLeast(1),
            height,
            Bitmap.Config.ARGB_8888
        )
        padded.copyPixelsFromBuffer(plane.buffer)

        val cropped = Bitmap.createBitmap(padded, 0, 0, width, height)
        padded.recycle()

        val scale = if (width > MAX_WIDTH) MAX_WIDTH.toFloat() / width.toFloat() else 1f
        val scaled = if (scale < 1f) {
            Bitmap.createScaledBitmap(
                cropped,
                (width * scale).toInt().coerceAtLeast(1),
                (height * scale).toInt().coerceAtLeast(1),
                true
            )
        } else {
            cropped
        }

        val bytes = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, bytes)
        if (scaled !== cropped) scaled.recycle()
        cropped.recycle()

        val encoded = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
        return "data:image/jpeg;base64,$encoded"
    }

    private fun finish(dataUrl: String?) {
        FrameBus.deliver(dataUrl)
        cleanup()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun cleanup() {
        runCatching { virtualDisplay?.release() }
        virtualDisplay = null
        runCatching { imageReader?.close() }
        imageReader = null
        runCatching { projection?.stop() }
        projection = null
        thread?.quitSafely()
        thread = null
        handler = null
    }

    override fun onDestroy() {
        cleanup()
        super.onDestroy()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.capture_channel_name),
            NotificationManager.IMPORTANCE_LOW
        )
        channel.description = getString(R.string.capture_channel_desc)
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification() = NotificationCompat.Builder(this, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_stat_nexus)
        .setContentTitle(getString(R.string.capture_notification_title))
        .setContentText(getString(R.string.capture_notification_body))
        .setOngoing(true)
        .setPriority(NotificationCompat.PRIORITY_LOW)
        .build()
}
