package net.thunderbird.thunderbolt

import android.os.Build
import android.view.View
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
    // Let the page reflow inside the smaller viewport. Scrolling the WebView
    // itself to the focused field would push the header off screen.
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.setOnScrollChangeListener { v, _, _, _, _ ->
            v.scrollTo(0, 0)
        }
        // In touch mode Android gives no view initial focus, so until the first touch
        // the WebView has none and the keyboard cannot attach to a focused field.
        // PlatformUtilsPlugin.showKeyboard needs it on a cold start from the widget.
        webView.post { webView.requestFocus() }
        resizeAboveKeyboard()
    }

    // Android 15+ enforces edge-to-edge. Older windows already handle the IME.
    // A resized WebView can report zero CSS safe area, even for the status bar.
    // Fit the whole content view to the unobscured window. The IME and navigation
    // bar overlap, so take their union and forward only the remaining insets.
    private fun resizeAboveKeyboard() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) return

        val content = findViewById<View>(android.R.id.content)
        // The bars now sit over the native DayNight window background.
        val lightBackground = !resources.configuration.isNightModeActive
        WindowInsetsControllerCompat(window, content).apply {
            isAppearanceLightStatusBars = lightBackground
            isAppearanceLightNavigationBars = lightBackground
        }

        val obstacles = WindowInsetsCompat.Type.systemBars() or
            WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val occupied = insets.getInsets(obstacles)
            view.setPadding(occupied.left, occupied.top, occupied.right, occupied.bottom)
            insets.inset(occupied)
        }
        ViewCompat.requestApplyInsets(content)
    }
}
