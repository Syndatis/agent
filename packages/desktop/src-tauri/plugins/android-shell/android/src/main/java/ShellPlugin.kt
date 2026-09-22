package com.syndatis.shell

import android.app.Activity
import android.graphics.Color
import android.view.ViewGroup
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Plugin

/**
 * Keeps the page clear of the system bars and the keyboard.
 *
 * The generated activity draws edge to edge, and with a modern target SDK
 * that cannot be turned off. The webview then extends under the status bar,
 * the navigation bar and the keyboard, and Android's webview reports none
 * of them through `env(safe-area-inset-*)`, so the page cannot pad itself.
 * This listens for the window insets and gives the webview margins equal to
 * them: the page is laid out in the space that remains, the composer sits
 * above the navigation bar and rises with the keyboard.
 *
 * The uncovered strips show the window background, painted the app's slate
 * so the status bar reads as part of the top bar and the navigation bar's
 * light icons stay legible.
 */
@TauriPlugin
class ShellPlugin(private val activity: Activity) : Plugin(activity) {
  override fun load(webView: WebView) {
    val window = activity.window
    window.decorView.setBackgroundColor(SLATE)
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    controller.isAppearanceLightStatusBars = false
    controller.isAppearanceLightNavigationBars = false

    ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      val params = view.layoutParams
      if (params is ViewGroup.MarginLayoutParams) {
        params.setMargins(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
        view.layoutParams = params
      }
      WindowInsetsCompat.CONSUMED
    }
    webView.post { ViewCompat.requestApplyInsets(webView) }
  }

  private companion object {
    val SLATE = Color.parseColor("#1d323e")
  }
}
