package net.thunderbird.thunderbolt

import android.view.View
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
    // Prevent the WebView from scrolling when the keyboard appears.
    // When the keyboard resizes the viewport (see resizeAboveKeyboard), the
    // WebView may also scroll to show the focused input, pushing the header
    // off-screen. The page's own scrollers bring the input into view instead.
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.setOnScrollChangeListener { v, _, _, _, _ ->
            v.scrollTo(0, 0)
        }
        resizeAboveKeyboard()
    }

    // From targetSdk 35 the app is edge-to-edge and adjustResize no longer shrinks
    // the window for the keyboard, so the WebView keeps its full height and the
    // keyboard covers the bottom of the page. Padding the content view by the IME
    // inset restores the resize: the page lays out above the keyboard and Chromium
    // scrolls the focused field into view. The IME inset is measured from the
    // screen bottom, so it includes the navigation bar, which the page already
    // reserves through `get_android_insets`: pad only the part above it.
    private fun resizeAboveKeyboard() {
        val content = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val systemBars = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
            val padding = maxOf(keyboard - systemBars, 0)
            view.setPadding(view.paddingLeft, view.paddingTop, view.paddingRight, padding)
            insets
        }
        ViewCompat.requestApplyInsets(content)
    }
}
