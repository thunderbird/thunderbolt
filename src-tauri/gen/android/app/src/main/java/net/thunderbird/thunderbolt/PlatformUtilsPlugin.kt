package net.thunderbird.thunderbolt

import android.app.Activity
import android.content.ContentValues
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import android.view.inputmethod.InputMethodManager
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

@TauriPlugin
class PlatformUtilsPlugin(private val activity: Activity) : Plugin(activity) {

    @Command
    fun getAndroidInsets(invoke: Invoke) {
        activity.runOnUiThread {
            val rootView = activity.window.decorView
            val insets = ViewCompat.getRootWindowInsets(rootView)

            if (insets == null) {
                invoke.resolve()
                return@runOnUiThread
            }

            val systemBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val density = activity.resources.displayMetrics.density

            val result = JSObject()
            result.put("adjustedInsetTop", (systemBars.top / density).toDouble())
            result.put("adjustedInsetBottom", (systemBars.bottom / density).toDouble())
            invoke.resolve(result)
        }
    }

    @Command
    fun setBarColor(invoke: Invoke) {
        activity.runOnUiThread {
            val args = invoke.getArgs()
            val style = args.getString("style", "system") ?: "system"
            val window = activity.window
            val controller = WindowInsetsControllerCompat(window, window.decorView)

            when (style) {
                "dark" -> {
                    controller.isAppearanceLightStatusBars = true
                    controller.isAppearanceLightNavigationBars = true
                }
                "light" -> {
                    controller.isAppearanceLightStatusBars = false
                    controller.isAppearanceLightNavigationBars = false
                }
            }

            invoke.resolve()
        }
    }

    /**
     * Shows the soft keyboard for the field focused in the WebView. Chromium raises it
     * for a programmatic focus only once the page has had a user gesture, which a page
     * cold-started from the home-screen widget never has. Called from
     * `src/lib/show-android-keyboard.ts` right after the composer takes focus.
     */
    @Command
    fun showKeyboard(invoke: Invoke) {
        activity.runOnUiThread {
            activity.currentFocus?.let { view ->
                activity.getSystemService(InputMethodManager::class.java).showSoftInput(view, 0)
            }
            invoke.resolve()
        }
    }

    /**
     * Saves base64 `data` into the public Downloads folder through MediaStore and
     * resolves with `{ name }`, the display name MediaStore actually used (it
     * suffixes a taken name). plugin-fs cannot do this: its `Download` is the
     * app-private getExternalFilesDir. Called from `src/lib/download.ts`, which
     * maps the stable reject codes (`needs_android_10`, `write_failed`) to the
     * words the user sees; the message carries the OS text for the console.
     */
    @Command
    fun saveToDownloads(invoke: Invoke) {
        // MediaStore.Downloads needs API 29, so Android 7-9 (minSdk 24) cannot save files.
        // To support them, write to Environment.getExternalStoragePublicDirectory with
        // WRITE_EXTERNAL_STORAGE.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            invoke.reject("Saving files needs Android 10 or later", "needs_android_10")
            return
        }
        // Tauri delivers plugin commands on the main thread, where decoding and writing a large
        // file would freeze the app long enough for Android to report it as not responding.
        Thread {
            try {
                invoke.resolve(writeToDownloads(invoke.getArgs()))
            } catch (error: Throwable) {
                // Throwable, so an OutOfMemoryError on a large file rejects instead of crashing the app.
                invoke.reject(error.message ?: error.toString(), "write_failed")
            }
        }.start()
    }

    /** A pending MediaStore item in Downloads, hidden from other apps until IS_PENDING is cleared. */
    private fun insertPending(name: String?, mimeType: String?): Uri {
        val pending = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
            put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        return activity.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, pending)
            ?: throw IOException("Could not create $name in Downloads")
    }

    /** Publishes a pending item and resolves with `{ name }`, the display name MediaStore used. */
    private fun publish(uri: Uri): JSObject {
        val resolver = activity.contentResolver
        resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        val name = resolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)!!.use {
            it.moveToFirst()
            it.getString(0)
        }
        val result = JSObject()
        result.put("name", name)
        return result
    }

    private fun writeToDownloads(args: JSObject): JSObject {
        val bytes = Base64.decode(args.getString("data"), Base64.DEFAULT)
        val resolver = activity.contentResolver
        val uri = insertPending(args.getString("name"), args.getString("mimeType"))
        try {
            resolver.openOutputStream(uri)!!.use { it.write(bytes) }
        } catch (error: Throwable) {
            // Don't leave a half-written file behind in the user's Downloads.
            resolver.delete(uri, null, null)
            throw error
        }
        return publish(uri)
    }

    /** A chunked save in progress: its pending item and the stream into it. */
    private class OpenSave(val uri: Uri, val stream: OutputStream)

    private val openSaves = ConcurrentHashMap<Long, OpenSave>()
    private val nextSaveId = AtomicLong()

    /** Every chunked-save step, in order and off the main thread. */
    private val saveExecutor = Executors.newSingleThreadExecutor()

    /**
     * Runs one chunked-save step on [saveExecutor]. A step that throws rejects with `write_failed`, or with
     * `no_open_save` for an id that isn't open; `cleanUp` then discards the save, so nothing half-written stays
     * in Downloads.
     */
    private fun saveStep(invoke: Invoke, cleanUp: Boolean, step: () -> JSObject?) {
        saveExecutor.execute {
            try {
                val result = step()
                if (result == null) invoke.resolve() else invoke.resolve(result)
            } catch (error: NoOpenSaveException) {
                invoke.reject(error.message ?: "No save is open", "no_open_save")
            } catch (error: Throwable) {
                if (cleanUp) {
                    discard(invoke.getArgs().optLong("id", -1))
                }
                invoke.reject(error.message ?: error.toString(), "write_failed")
            }
        }
    }

    private class NoOpenSaveException(id: Long) : Exception("No save $id is open")

    private fun openSave(id: Long): OpenSave = openSaves[id] ?: throw NoOpenSaveException(id)

    /** Closes and deletes a save quietly, if it's still open. */
    private fun discard(id: Long) {
        val save = openSaves.remove(id) ?: return
        runCatching { save.stream.close() }
        runCatching { activity.contentResolver.delete(save.uri, null, null) }
            .onFailure { Log.w("PlatformUtilsPlugin", "Could not delete the unfinished ${save.uri} from Downloads", it) }
    }

    /**
     * Starts a chunked save into Downloads, for files too large to send in one call (the backup archive):
     * inserts a pending MediaStore item and opens a stream into it. Resolves with `{ id }`. The same commands
     * as `platform_utils.rs` on desktop; chunks arrive as base64, because Android IPC is JSON.
     */
    @Command
    fun beginSave(invoke: Invoke) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            invoke.reject("Saving files needs Android 10 or later", "needs_android_10")
            return
        }
        saveStep(invoke, cleanUp = false) {
            val args = invoke.getArgs()
            val uri = insertPending(args.getString("name"), args.getString("mimeType"))
            val stream = try {
                activity.contentResolver.openOutputStream(uri) ?: throw IOException("Could not open the file in Downloads")
            } catch (error: Throwable) {
                activity.contentResolver.delete(uri, null, null)
                throw error
            }
            val id = nextSaveId.getAndIncrement()
            openSaves[id] = OpenSave(uri, stream)
            JSObject().apply { put("id", id) }
        }
    }

    /** Writes one base64 chunk `{ id, data }`. A failed write deletes the pending item. */
    @Command
    fun appendSave(invoke: Invoke) {
        saveStep(invoke, cleanUp = true) {
            val args = invoke.getArgs()
            openSave(args.getLong("id")).stream.write(Base64.decode(args.getString("data"), Base64.DEFAULT))
            null
        }
    }

    /** Closes the stream, publishes the item, and resolves with `{ name }`. */
    @Command
    fun finishSave(invoke: Invoke) {
        saveStep(invoke, cleanUp = true) {
            val id = invoke.getArgs().getLong("id")
            val save = openSave(id)
            save.stream.close()
            val result = publish(save.uri)
            openSaves.remove(id)
            result
        }
    }

    /** Closes the stream and deletes the pending item. */
    @Command
    fun abortSave(invoke: Invoke) {
        saveStep(invoke, cleanUp = false) {
            val id = invoke.getArgs().getLong("id")
            openSave(id)
            discard(id)
            null
        }
    }
}
