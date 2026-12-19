/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package net.thunderbird.thunderbolt.pages

import android.app.Activity
import android.app.DownloadManager
import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.lang.ref.WeakReference

@InvokeArg
class PageInsets {
    var top: Double = 0.0
    var right: Double = 0.0
    var bottom: Double = 0.0
    var left: Double = 0.0
}

@InvokeArg
class PageBounds {
    var x: Double = 0.0
    var y: Double = 0.0
    var width: Double = 1.0
    var height: Double = 1.0
    var clip: PageInsets? = null
}

@InvokeArg
class PageArgs {
    var epoch: Long = 0
    var label: String? = null
    var url: String? = null
    var html: String? = null
    var bounds: PageBounds? = null
    var hidden: Boolean = false
    var visible: Boolean = false
    var enabled: Boolean = false
    var action: String? = null
    var script: String? = null
}

private fun allowedUrl(value: String): Boolean {
    if (value == "about:blank") return true
    if (value.length > 8192) return false
    val uri = Uri.parse(value)
    return uri.scheme?.lowercase() in setOf("http", "https") && !uri.host.isNullOrEmpty()
}

/** What an artifact's address reads as: it is a document, not a site, and `about:blank` would read as an empty tab. */
private const val ARTIFACT_ADDRESS = "about:srcdoc"

/**
 * Holds a page's view. While `passThrough` is set it takes no touches, so a hidden artifact that is still drawing
 * (and so can be shown without a blank frame) cannot get in the way of what is behind it.
 */
class PageContainer(activity: Activity) : FrameLayout(activity) {
    var passThrough = false

    override fun dispatchTouchEvent(event: android.view.MotionEvent): Boolean =
        if (passThrough) false else super.dispatchTouchEvent(event)
}

/**
 * A download handed to the system's DownloadManager that has not finished yet. The request is kept so it can be tried
 * again under another name: the manager fails rather than overwrite a file it was told to write to.
 */
private class PendingDownload(
    val id: Long,
    val url: String,
    val fromLoad: Boolean,
    val name: String,
    val userAgent: String?,
    val mimeType: String?,
    val attempt: Int,
)

/** The most names tried for one download before giving up. */
private const val MAX_DOWNLOAD_ATTEMPTS = 20

/** `report.pdf`, then `report (1).pdf`, `report (2).pdf`: the name for the given attempt. */
private fun withSuffix(name: String, attempt: Int): String {
    if (attempt == 0) return name
    val dot = name.lastIndexOf('.')
    return if (dot > 0) "${name.substring(0, dot)} ($attempt)${name.substring(dot)}" else "$name ($attempt)"
}

private class Page(
    val epoch: Long,
    val view: WebView,
    val container: PageContainer,
    var currentUrl: String,
    val artifact: Boolean = false,
) {
    var alive = true
    var loading = false
    var error: String? = null
    /** A download could not be started or saved; cleared by the next navigation. */
    var downloadBlocked = false
    val pendingDownloads = mutableListOf<PendingDownload>()
    /** The most recent downloads this page finished, oldest first, for the app to report. */
    val downloads = mutableListOf<JSONObject>()
    /** Counts the page's navigations, so the app can tell a result that belongs to an earlier page. */
    var navigations = 0
    /** A document has finished loading, so a later download came from something the user did on the page. */
    var loadedOnce = false

    fun recordDownload(url: String, name: String, saved: Boolean, fromLoad: Boolean) {
        val id = (downloads.lastOrNull()?.optInt("id") ?: 0) + 1
        downloads.add(
            JSONObject().put("id", id).put("url", url).put("name", name).put("saved", saved)
                .put("fromLoad", fromLoad).put("navigation", navigations)
        )
        if (downloads.size > 8) downloads.removeAt(0)
    }
    var title = ""
    val newTabUrls = mutableListOf<String>()
    /**
     * A tapped link opens the app's browser panel instead of loading here: for pages with no navigation controls of
     * their own (an artifact, or a website shown inline in a chat).
     */
    var opensLinks = artifact

    fun state(): JSObject {
        val urls = JSONArray(newTabUrls)
        newTabUrls.clear()
        return JSObject()
            .put("url", if (artifact) ARTIFACT_ADDRESS else if (alive) view.url ?: currentUrl else currentUrl)
            .put("title", title)
            .put("isLoading", loading)
            .put("canGoBack", alive && view.canGoBack())
            .put("canGoForward", alive && view.canGoForward())
            .put("faviconUrls", JSONArray())
            .put("newTabUrls", urls)
            .put("downloadBlocked", downloadBlocked)
            .put("downloads", JSONArray(downloads))
            .put("navigation", navigations)
            .put("error", error ?: JSONObject.NULL)
    }

    fun close() {
        (container.parent as? ViewGroup)?.removeView(container)
        if (alive) {
            view.stopLoading()
            container.removeView(view)
            view.destroy()
            alive = false
        }
    }
}

/** Browser pages never inherit Tauri's WebView class, bridge, schemes, or host profile. */
@TauriPlugin
class PagesPlugin(private val activity: Activity) : Plugin(activity) {
    private var host = WeakReference<WebView>(null)
    private val pages = mutableMapOf<String, Page>()
    private var minimumEpoch: Long = 0
    private val popups = mutableSetOf<WebView>()
    private val main = Handler(Looper.getMainLooper())
    // A dedicated profile keeps app.thunderbolt.io in a page from sharing host
    // authentication/storage. All browser tabs intentionally share this profile.
    private val profileName = "thunderbolt-browser-pages"
    // Artifacts get a profile of their own: they never share cookies or storage with browser tabs or the host.
    private val artifactProfileName = "thunderbolt-artifacts"

    override fun load(webView: WebView) {
        activity.runOnUiThread {
            closeAll()
            host = WeakReference(webView)
        }
    }

    override fun onDestroy(activity: AppCompatActivity) {
        closeAll()
        host.clear()
    }

    private fun closeAll() {
        pages.values.forEach { it.close() }
        pages.clear()
        popups.toList().forEach { it.destroy() }
        popups.clear()
    }

    private fun run(invoke: Invoke, block: (PageArgs) -> Unit) {
        try {
            val args = invoke.parseArgs(PageArgs::class.java)
            activity.runOnUiThread {
                try { block(args) }
                catch (error: Exception) { invoke.reject(error.message ?: "Page operation failed") }
            }
        } catch (error: Exception) { invoke.reject(error.message ?: "Invalid page request") }
    }

    private fun page(args: PageArgs): Page {
        val page = pages[args.label] ?: error("The page is closed")
        check(page.epoch == args.epoch) { "The page belongs to an earlier session" }
        return page
    }

    private fun livePage(args: PageArgs): Page = page(args).also {
        check(it.alive) { "The page process stopped. Close and reopen this tab." }
    }

    @Suppress("DEPRECATION")
    private fun present(page: Page, bounds: PageBounds, visible: Boolean) {
        val hostView = host.get() ?: error("The main webview is unavailable")
        val parent = hostView.parent as? ViewGroup ?: error("The main view is detached")
        val hostPosition = IntArray(2)
        val parentPosition = IntArray(2)
        hostView.getLocationInWindow(hostPosition)
        parent.getLocationInWindow(parentPosition)
        val scale = hostView.scale.takeIf { it > 0 } ?: activity.resources.displayMetrics.density
        val clip = bounds.clip ?: PageInsets()
        // A hidden artifact stays attached, full size and drawing, only transparent and untouchable: Chromium stops
        // drawing an INVISIBLE or GONE WebView, and rebuilding its surface when it is shown is the blank flash a
        // loaded artifact showed. Its height is still measured at its real size.
        val concealed = page.artifact && page.alive && !visible
        page.container.passThrough = concealed
        page.container.alpha = if (concealed) 0f else 1f
        // The main view's parent measures children with margins, so a bare ViewGroup.LayoutParams crashes it.
        page.container.layoutParams = FrameLayout.LayoutParams(
            ((bounds.width - clip.left - clip.right) * scale).toInt().coerceAtLeast(1),
            ((bounds.height - clip.top - clip.bottom) * scale).toInt().coerceAtLeast(1),
        )
        page.container.x = hostPosition[0] - parentPosition[0] + ((bounds.x + clip.left) * scale).toFloat()
        page.container.y = hostPosition[1] - parentPosition[1] + ((bounds.y + clip.top) * scale).toFloat()
        page.view.layoutParams = FrameLayout.LayoutParams(
            (bounds.width * scale).toInt().coerceAtLeast(1),
            (bounds.height * scale).toInt().coerceAtLeast(1),
        )
        page.view.x = (-clip.left * scale).toFloat()
        page.view.y = (-clip.top * scale).toFloat()
        if (page.container.parent !== parent) parent.addView(page.container)
        page.container.visibility = when {
            !page.alive -> View.GONE
            visible || page.artifact -> View.VISIBLE
            else -> View.GONE
        }
    }

    private fun isolatedWebView(profile: String = profileName): WebView {
        check(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            "Update Android System WebView to use the in-app browser with isolated storage."
        }
        return WebView(activity).also { WebViewCompat.setProfile(it, profile) }
    }

    @Command
    fun capabilities(invoke: Invoke) {
        activity.runOnUiThread {
            invoke.resolve(JSObject()
                .put("available", WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
                .put("nativeInput", false).put("screenshot", false).put("isolatedSession", true))
        }
    }

    @Command
    fun create(invoke: Invoke) = run(invoke) { args ->
        check(args.epoch >= minimumEpoch) { "The main page navigated" }
        val label = args.label ?: error("A page label is required")
        check(!pages.containsKey(label)) { "The page already exists" }
        val url = args.url ?: error("A page URL is required")
        check(allowedUrl(url)) { "An HTTP(S) page address is required" }
        val bounds = args.bounds ?: error("Page bounds are required")
        val view = isolatedWebView()
        val container = PageContainer(activity).apply { clipChildren = true; clipToPadding = true }
        container.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val page = Page(args.epoch, view, container, url)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            useWideViewPort = true
            loadWithOverviewMode = true
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                openInPanel(page, request) || (request.isForMainFrame && !allowedUrl(request.url.toString()))

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                page.currentUrl = url ?: page.currentUrl
                page.loading = true
                page.error = null
                page.downloadBlocked = false
                page.navigations += 1
            }

            override fun onPageFinished(view: WebView, url: String?) {
                page.loading = false
                page.loadedOnce = true
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    page.error = error.description.toString()
                    page.loading = false
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                page.error = "The page process stopped. Close and reopen this tab."
                page.loading = false
                page.close()
                return true
            }
        }
        // Without a listener Android drops downloads silently, so each one is handed to the system's DownloadManager.
        view.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            startDownload(page, url, userAgent, contentDisposition, mimeType)
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onReceivedTitle(view: WebView, title: String?) { page.title = title.orEmpty() }
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                if (!isUserGesture || page.newTabUrls.size >= 8) return false
                val popup = isolatedWebView()
                popups.add(popup)
                var finished = false
                val finish: (String?) -> Unit = finish@{ destination ->
                    if (finished) return@finish
                    finished = true
                    if (pages[label] === page && destination != null && destination != "about:blank" && allowedUrl(destination) && page.newTabUrls.size < 8) {
                        page.newTabUrls.add(destination)
                    }
                    // Destroy outside WebView's navigation callback.
                    main.post { if (popups.remove(popup)) popup.destroy() }
                }
                popup.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                        finish(request.url.toString())
                        return true
                    }
                    override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) { finish(url) }
                }
                (resultMsg.obj as WebView.WebViewTransport).webView = popup
                resultMsg.sendToTarget()
                main.postDelayed({ if (popups.remove(popup)) popup.destroy() }, 5_000)
                return true
            }
        }
        try {
            present(page, bounds, !args.hidden && url != "about:blank")
            pages[label] = page
            page.loading = true
            view.loadUrl(url)
            invoke.resolve()
        } catch (error: Exception) {
            page.close()
            throw error
        }
    }

    /** Opens model-authored HTML offline: no network, navigation, popups, storage or bridge. */
    @Command
    fun createArtifact(invoke: Invoke) = run(invoke) { args ->
        check(args.epoch >= minimumEpoch) { "The main page navigated" }
        val label = args.label ?: error("A page label is required")
        check(!pages.containsKey(label)) { "The page already exists" }
        val html = args.html ?: error("An HTML document is required")
        val bounds = args.bounds ?: error("Page bounds are required")
        val view = isolatedWebView(artifactProfileName)
        val container = PageContainer(activity).apply { clipChildren = true; clipToPadding = true }
        container.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val page = Page(args.epoch, view, container, ARTIFACT_ADDRESS, artifact = true)
        view.settings.apply {
            javaScriptEnabled = true
            // The offline policy: the engine refuses the network itself, beneath the document's CSP.
            blockNetworkLoads = true
            domStorageEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_NO_CACHE
            useWideViewPort = true
            loadWithOverviewMode = true
        }
        view.webViewClient = object : WebViewClient() {
            // The initial document is not a navigation callback; links, redirects and `location =` all are.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                openInPanel(page, request)
                return true
            }

            // Inline `data:` and `blob:` resources are the document's own; anything else is refused.
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                if (request.url.scheme in setOf("data", "blob")) null
                else WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                page.loading = true
                page.error = null
            }

            override fun onPageFinished(view: WebView, url: String?) { page.loading = false }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                page.error = "The page process stopped. Close and reopen this tab."
                page.loading = false
                page.close()
                return true
            }
        }
        try {
            present(page, bounds, !args.hidden)
            pages[label] = page
            page.loading = true
            view.loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
            invoke.resolve()
        } catch (error: Exception) {
            page.close()
            throw error
        }
    }

    /**
     * Records a tapped web link for the app to open in its browser panel. Only a user's tap counts: a redirect or
     * `location =` has no gesture. In-page anchors never reach this callback.
     */
    private fun openInPanel(page: Page, request: WebResourceRequest): Boolean {
        if (!page.opensLinks || !request.isForMainFrame || !request.hasGesture() || request.isRedirect) return false
        val url = request.url.toString()
        if (url == "about:blank" || !allowedUrl(url)) return false
        if (page.newTabUrls.size < 8) page.newTabUrls.add(url)
        return true
    }

    @Command
    fun setInlineLinks(invoke: Invoke) = run(invoke) { args ->
        val page = page(args)
        page.opensLinks = page.artifact || args.enabled
        invoke.resolve()
    }

    @Command
    fun present(invoke: Invoke) = run(invoke) { args ->
        present(page(args), args.bounds ?: error("Page bounds are required"), args.visible)
        invoke.resolve()
    }

    @Command
    fun navigate(invoke: Invoke) = run(invoke) { args ->
        val page = livePage(args)
        check(!page.artifact) { "An artifact cannot be navigated" }
        val url = args.url ?: error("A page URL is required")
        check(allowedUrl(url)) { "An HTTP(S) page address is required" }
        page.error = null
        page.downloadBlocked = false
        page.currentUrl = url
        page.loading = true
        page.view.loadUrl(url)
        invoke.resolve()
    }

    @Command
    fun action(invoke: Invoke) = run(invoke) { args ->
        val page = livePage(args)
        check(!page.artifact) { "An artifact cannot be navigated" }
        page.error = null
        page.downloadBlocked = false
        when (args.action) {
            "back" -> if (page.view.canGoBack()) page.view.goBack()
            "forward" -> if (page.view.canGoForward()) page.view.goForward()
            "reload" -> page.view.reload()
            "stop" -> { page.view.stopLoading(); page.loading = false }
            else -> error("Unsupported page navigation action")
        }
        invoke.resolve()
    }

    /**
     * Saves a download into the public Downloads folder through the DownloadManager, as the browser's own downloads do.
     * The page's session cookies go with it, since the page lives in an isolated profile the manager cannot see.
     */
    private fun startDownload(page: Page, url: String, userAgent: String?, contentDisposition: String?, mimeType: String?) {
        page.loading = false
        // A `blob:` or `data:` address lives inside the page, where the manager cannot fetch it.
        if (!allowedUrl(url) || url == "about:blank") {
            page.downloadBlocked = true
            return
        }
        try {
            val name = URLUtil.guessFileName(url, contentDisposition, mimeType)
            page.pendingDownloads.add(enqueueDownload(url, userAgent, mimeType, name, 0, !page.loadedOnce))
        } catch (error: Exception) {
            page.downloadBlocked = true
        }
    }

    /** Hands one attempt to the DownloadManager, which writes to the exact name it is given and never renames. */
    private fun enqueueDownload(
        url: String, userAgent: String?, mimeType: String?, name: String, attempt: Int, fromLoad: Boolean,
    ): PendingDownload {
        val file = withSuffix(name, attempt)
        val request = DownloadManager.Request(Uri.parse(url))
            .setTitle(file)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, file)
        if (mimeType != null) request.setMimeType(mimeType)
        if (userAgent != null) request.addRequestHeader("User-Agent", userAgent)
        val cookies = ProfileStore.getInstance().getOrCreateProfile(profileName).cookieManager.getCookie(url)
        if (cookies != null) request.addRequestHeader("Cookie", cookies)
        val manager = activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
        return PendingDownload(manager.enqueue(request), url, fromLoad, name, userAgent, mimeType, attempt)
    }

    /** What the DownloadManager says a download became: the file's name, whether it was saved, and why not. */
    private class DownloadResult(val name: String, val saved: Boolean, val reason: Int)

    /**
     * Moves the downloads the DownloadManager has finished from `pendingDownloads` into the page's results. One that
     * failed because its name was taken is tried again under the next free name, as a browser would.
     */
    private fun settleDownloads(page: Page) {
        if (page.pendingDownloads.isEmpty()) return
        val manager = activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
        val finished = mutableListOf<PendingDownload>()
        val retried = mutableListOf<PendingDownload>()
        for (pending in page.pendingDownloads) {
            val result = manager.query(DownloadManager.Query().setFilterById(pending.id)).use {
                if (!it.moveToFirst()) return@use DownloadResult("", false, 0)
                val status = it.getInt(it.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
                if (status != DownloadManager.STATUS_SUCCESSFUL && status != DownloadManager.STATUS_FAILED) return@use null
                val local = it.getString(it.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI))
                val title = it.getString(it.getColumnIndexOrThrow(DownloadManager.COLUMN_TITLE)).orEmpty()
                val reason = it.getInt(it.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON))
                DownloadResult(
                    local?.let { uri -> Uri.parse(uri).lastPathSegment } ?: title,
                    status == DownloadManager.STATUS_SUCCESSFUL,
                    reason,
                )
            } ?: continue
            finished.add(pending)
            if (!result.saved && result.reason == DownloadManager.ERROR_FILE_ALREADY_EXISTS &&
                pending.attempt + 1 < MAX_DOWNLOAD_ATTEMPTS
            ) {
                try {
                    retried.add(
                        enqueueDownload(
                            pending.url, pending.userAgent, pending.mimeType, pending.name, pending.attempt + 1,
                            pending.fromLoad,
                        )
                    )
                    continue
                } catch (error: Exception) {
                    // Fall through and report the failure.
                }
            }
            page.recordDownload(pending.url, result.name, result.saved, pending.fromLoad)
        }
        page.pendingDownloads.removeAll(finished)
        page.pendingDownloads.addAll(retried)
    }

    @Command
    fun state(invoke: Invoke) = run(invoke) { args ->
        val page = page(args)
        settleDownloads(page)
        invoke.resolve(page.state())
    }

    @Command
    fun close(invoke: Invoke) = run(invoke) { args ->
        val page = pages[args.label]
        if (page != null && page.epoch == args.epoch) { pages.remove(args.label); page.close() }
        invoke.resolve()
    }

    /** Only Rust's fixed observer/picker methods can invoke this; there is no frontend eval command. */
    @Command
    fun evaluate(invoke: Invoke) = run(invoke) { args ->
        val page = livePage(args)
        val script = args.script ?: error("No host observation supplied")
        page.view.evaluateJavascript(script) { raw ->
            try {
                check(pages[args.label] === page && page.alive) { "The page closed during observation" }
                val value = JSONArray("[$raw]").get(0)
                check(value is String) { "The page returned no observation" }
                invoke.resolveObject(value)
            } catch (error: Exception) { invoke.reject(error.message ?: "Invalid page observation") }
        }
    }

    /** Closes every page, then erases the shared profile's cookies and storage for the next account. */
    @Command
    fun clear_data(invoke: Invoke) {
        activity.runOnUiThread {
            closeAll()
            try {
                check(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    "Update Android System WebView to clear in-app browser data."
                }
                // The named profile has its own cookie jar and storage; the global managers only cover the default one.
                val profile = ProfileStore.getInstance().getOrCreateProfile(profileName)
                profile.cookieManager.removeAllCookies(null)
                profile.webStorage.deleteAllData()
                invoke.resolve()
            } catch (error: Exception) { invoke.reject(error.message ?: "Could not clear browser data") }
        }
    }

    /** A delayed cleanup may only remove pages from older host documents. */
    @Command
    fun reset(invoke: Invoke) = run(invoke) { args ->
        minimumEpoch = maxOf(minimumEpoch, args.epoch)
        val labels = pages.filterValues { it.epoch < args.epoch }.keys.toList()
        labels.forEach { pages.remove(it)?.close() }
        invoke.resolve()
    }
}
