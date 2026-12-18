package net.thunderbird.thunderbolt

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews

/**
 * Home-screen "Ask Thunderbolt" widget. It is launcher-only by design: the launcher
 * draws `RemoteViews` on the home screen, so the widget shows no account data, and
 * every tap opens the app at a new chat.
 *
 * The tap is an explicit VIEW intent at [MainActivity] carrying [NEW_CHAT_URL].
 * The deep-link plugin forwards it to JS only because that URL matches the
 * `thunderbolt://widget` entry under `plugins.deep-link.mobile` in
 * tauri.android.conf.json; `src/hooks/use-deep-link-listener.ts` routes it and
 * holds the same URL.
 */
class AskWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        val views = RemoteViews(context.packageName, R.layout.widget_ask).apply {
            setOnClickPendingIntent(R.id.widget_ask_root, newChatIntent(context))
        }
        appWidgetManager.updateAppWidget(appWidgetIds, views)
    }

    private fun newChatIntent(context: Context): PendingIntent {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(NEW_CHAT_URL), context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return PendingIntent.getActivity(
            context,
            0,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    companion object {
        const val NEW_CHAT_URL = "thunderbolt://widget/new-chat"
    }
}
