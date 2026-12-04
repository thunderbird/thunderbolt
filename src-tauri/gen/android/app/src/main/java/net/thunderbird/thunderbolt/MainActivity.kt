package net.thunderbird.thunderbolt

import android.view.View
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
    // Prevent the WebView from scrolling when the keyboard appears.
    // With adjustResize, the viewport shrinks but the WebView may also scroll
    // to show the focused input, pushing the header off-screen.
    // Our JS-based approach (useKeyboardInset + --kb CSS variable) handles
    // keyboard layout instead.
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.setOnScrollChangeListener { v, _, _, _, _ ->
            v.scrollTo(0, 0)
        }
        resizeForKeyboard()
    }

    // An edge-to-edge window is not resized for the keyboard, so the WebView keeps its
    // full height, never sees the keyboard and lays the composer out behind it. Shrinking
    // the content view by the keyboard's height gives the WebView the resize it needs.
    // The web already pads its bottom by the system bars (`--safe-area-bottom-padding`,
    // from PlatformUtilsPlugin.getAndroidInsets), so that part is left to it.
    private fun resizeForKeyboard() {
        val content = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val systemBars = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
            val bottom = (keyboard - systemBars).coerceAtLeast(0)
            view.setPadding(view.paddingLeft, view.paddingTop, view.paddingRight, bottom)
            insets
        }
    }
}
