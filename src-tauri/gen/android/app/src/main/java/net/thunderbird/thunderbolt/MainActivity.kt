package net.thunderbird.thunderbolt

import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
    // From targetSdk 35 the app is edge-to-edge and adjustResize no longer
    // shrinks the window, so the WebView keeps its full height under the
    // keyboard and the page never learns the keyboard is there: bottom sheets
    // and the composer stay behind it. Padding the content view by the IME
    // inset gives that space back, so the page's viewport shrinks as it does in
    // a browser. The system bars stay edge to edge and the page keeps padding
    // for them from getAndroidInsets, even with the keyboard open, so the IME
    // inset (which includes the navigation bar) is padded less the bar: the
    // WebView ends one bar height under the keyboard's top and the page's own
    // bottom padding fills that strip instead of stacking above the keyboard.
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val content = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val systemBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(0, 0, 0, maxOf(ime.bottom - systemBars.bottom, 0))
            insets
        }
    }

    // Prevent the WebView from scrolling when the keyboard appears.
    // With the viewport shrunk, the WebView may also scroll to show the
    // focused input, pushing the header off-screen.
    // Our JS-based approach (useKeyboardInset + --kb CSS variable) handles
    // keyboard layout instead.
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.setOnScrollChangeListener { v, _, _, _, _ ->
            v.scrollTo(0, 0)
        }
    }
}
