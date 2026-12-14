# NEXUS AI - keep the JavaScript bridge reachable from the WebView.
-keepattributes JavascriptInterface
-keepattributes *Annotation*

-keepclassmembers class ai.nexus.app.NexusBridge {
    public *;
}

-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

-keep class ai.nexus.app.FrameBus { *; }
-keep class ai.nexus.app.OverlayBus { *; }
-keep class ai.nexus.app.OverlayState { *; }

-dontwarn android.media.projection.**
