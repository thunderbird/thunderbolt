package net.thunderbird.thunderbolt

import android.view.View
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
    // Prevent the WebView from scrolling when the keyboard appears.
    // With adjustResize, the viewport shrinks but the WebView may also scroll
    // to show the focused input, pushing the header off-screen. The page lays
    // itself out in the shrunk viewport (see resizeAboveKeyboard) instead.
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.setOnScrollChangeListener { v, _, _, _, _ ->
            v.scrollTo(0, 0)
        }
        resizeAboveKeyboard()
    }

    // Edge-to-edge, which targetSdk 35+ enforces, stops adjustResize from
    // shrinking the window, so the keyboard covers the bottom of the page and
    // the WebView's viewport never reports it. Pad the content container so the
    // page's bottom safe-area padding (the navigation bar's height, which the
    // web side keeps applying) sits under the keyboard and the content above it
    // ends at the keyboard's top edge, as adjustResize did.
    private fun resizeAboveKeyboard() {
        val content = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val keyboardBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val navigationBottom = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
            val padding = maxOf(0, keyboardBottom - navigationBottom)
            view.setPadding(view.paddingLeft, view.paddingTop, view.paddingRight, padding)
            insets
        }
        ViewCompat.requestApplyInsets(content)
    }
}
