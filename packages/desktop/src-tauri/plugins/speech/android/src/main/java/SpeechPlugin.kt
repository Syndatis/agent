package com.syndatis.speech

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.speech.ModelDownloadListener
import android.speech.RecognitionListener
import android.speech.RecognitionSupport
import android.speech.RecognitionSupportCallback
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.Locale

private const val MICROPHONE = "microphone"
private const val TAG = "SyndatisSpeech"

@InvokeArg
class StartArgs {
  /** BCP-47 tag, e.g. "en-US"; the device default when absent. */
  var language: String? = null
  /** Stream interim hypotheses as `partial` events. */
  var partialResults: Boolean = true
  /** Prefer the on-device recogniser where the OS offers one (Android 12+). */
  var preferOnDevice: Boolean = true
  /**
   * Never a cloud recogniser: without an on-device one, the platform's
   * recogniser is asked to work offline (EXTRA_PREFER_OFFLINE).
   */
  var requireLocal: Boolean = true
}

/**
 * Speech-to-text on the platform's `SpeechRecognizer`, on the device.
 *
 * The on-device recogniser (Android 12+) when the phone has one; on Android 13+
 * its language model is checked first and downloaded when it is missing.
 * Otherwise the platform's recogniser, told to stay offline. Dictation never
 * goes to a cloud service.
 *
 * One recogniser at a time. `start` asks for the microphone if needed, then
 * listens until the user stops talking (or `stop` is called); every interim
 * hypothesis goes out as a `partial` event, the accepted transcript as
 * `result`, and the recogniser going quiet as `end`, so the composer can show
 * the words as they arrive and replace them with the final text.
 *
 * `SpeechRecognizer` must be created and driven on the main thread; every
 * entry point hops there.
 */
@TauriPlugin(
  permissions = [
    Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = MICROPHONE)
  ]
)
class SpeechPlugin(private val activity: Activity) : Plugin(activity) {
  private var recognizer: SpeechRecognizer? = null
  private var listening = false
  /** The request being listened to, for downloading its language model on a "language unavailable" error. */
  private var lastIntent: Intent? = null
  /** How the current recognition runs ("on-device" / "offline"), and the on-device model's download, if one is under way. */
  private var lastMode: String? = null
  private var lastDownload: String? = null
  /** Kept until its download reports back: destroying it cancels the download. */
  private var downloader: SpeechRecognizer? = null
  /** The on-device recogniser asked whether it has the language's model, before listening starts. */
  private var probing: SpeechRecognizer? = null
  /** Bumped by every teardown: an answer to an older `start` must not open the microphone. */
  private var generation = 0

  private fun onDeviceAvailable(): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)

  @Command
  fun isAvailable(invoke: Invoke) {
    val onDevice = onDeviceAvailable()
    val available = onDevice || SpeechRecognizer.isRecognitionAvailable(activity)
    val out = JSObject()
    out.put("available", available)
    out.put("onDevice", onDevice)
    out.put("mode", if (onDevice) "on-device" else "offline")
    if (!available) out.put("reason", "No speech recognition service is installed on this device.")
    invoke.resolve(out)
  }

  @Command
  fun start(invoke: Invoke) {
    if (getPermissionState(MICROPHONE) != app.tauri.PermissionState.GRANTED) {
      requestPermissionForAlias(MICROPHONE, invoke, "microphoneGranted")
      return
    }
    begin(invoke)
  }

  @PermissionCallback
  fun microphoneGranted(invoke: Invoke) {
    if (getPermissionState(MICROPHONE) == app.tauri.PermissionState.GRANTED) {
      begin(invoke)
    } else {
      invoke.reject("Microphone permission was denied.", "permission-denied")
    }
  }

  @Command
  fun stop(invoke: Invoke) {
    activity.runOnUiThread {
      // Ends the audio and lets the recogniser deliver what it heard.
      recognizer?.stopListening()
      invoke.resolve()
    }
  }

  @Command
  fun cancel(invoke: Invoke) {
    activity.runOnUiThread {
      teardown()
      emit("end", JSObject().apply { put("cancelled", true) })
      invoke.resolve()
    }
  }

  override fun onPause() {
    // A recogniser left running in the background keeps the microphone open.
    activity.runOnUiThread {
      if (listening || probing != null) {
        teardown()
        emit("end", JSObject().apply { put("cancelled", true) })
      }
    }
  }

  override fun onDestroy(activity: AppCompatActivity) {
    activity.runOnUiThread {
      teardown()
      downloader?.destroy()
      downloader = null
    }
  }

  private fun begin(invoke: Invoke) {
    val args = invoke.parseArgs(StartArgs::class.java)
    activity.runOnUiThread {
      teardown()
      val token = generation
      val language = args.language?.takeIf { it.isNotBlank() } ?: Locale.getDefault().toLanguageTag()
      val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, args.partialResults)
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, activity.packageName)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
        if (args.requireLocal) putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
      }
      if (!(args.preferOnDevice && onDeviceAvailable())) {
        listenOffline(intent, invoke)
      } else if (Build.VERSION.SDK_INT >= 33) {
        // Make sure the on-device model for this language is there; fetch it when it is not.
        val r = SpeechRecognizer.createOnDeviceSpeechRecognizer(activity)
        probing = r
        r.checkRecognitionSupport(intent, activity.mainExecutor, object : RecognitionSupportCallback {
          override fun onSupportResult(support: RecognitionSupport) {
            // Cancelled, paused or started again meanwhile: teardown destroyed `r`.
            if (token != generation) {
              invoke.reject("Dictation was cancelled.", "cancelled")
              return
            }
            probing = null
            when {
              support.installedOnDeviceLanguages.any { sameLanguage(it, language) } -> listen(r, intent, invoke, "on-device")
              // The model is on its way: dictate offline meanwhile rather than refuse. Refusing left the
              // microphone doing nothing for as long as the download took, which may be until Wi-Fi.
              support.pendingOnDeviceLanguages.any { sameLanguage(it, language) } -> {
                r.destroy()
                listenOffline(intent, invoke, "pending")
              }
              support.supportedOnDeviceLanguages.any { sameLanguage(it, language) } -> {
                r.destroy()
                downloadModel(intent)
                listenOffline(intent, invoke, "started")
              }
              else -> {
                // The on-device recogniser has no model for this language at all.
                r.destroy()
                listenOffline(intent, invoke)
              }
            }
          }
          override fun onError(error: Int) {
            if (token != generation) {
              invoke.reject("Dictation was cancelled.", "cancelled")
              return
            }
            probing = null
            r.destroy()
            listenOffline(intent, invoke)
          }
        })
      } else {
        listen(SpeechRecognizer.createOnDeviceSpeechRecognizer(activity), intent, invoke, "on-device")
      }
    }
  }

  /**
   * The platform's recogniser, asked to stay offline (the intent carries EXTRA_PREFER_OFFLINE).
   * `modelDownload` says the on-device model for the language is "started" or "pending".
   */
  private fun listenOffline(intent: Intent, invoke: Invoke, modelDownload: String? = null) {
    if (!SpeechRecognizer.isRecognitionAvailable(activity)) {
      invoke.reject("No speech recognition service is installed on this device.", "unavailable")
      return
    }
    listen(SpeechRecognizer.createSpeechRecognizer(activity), intent, invoke, "offline", modelDownload)
  }

  private fun listen(r: SpeechRecognizer, intent: Intent, invoke: Invoke, mode: String, modelDownload: String? = null) {
    r.setRecognitionListener(listener)
    recognizer = r
    lastIntent = intent
    lastMode = mode
    lastDownload = modelDownload
    listening = true
    r.startListening(intent)
    val out = JSObject()
    out.put("onDevice", mode == "on-device")
    out.put("mode", mode)
    if (modelDownload != null) out.put("modelDownload", modelDownload)
    invoke.resolve(out)
  }

  /**
   * Fetch the on-device model for the intent's language. Asked plainly, Google's recogniser opens a download
   * screen of its own, which Android blocks as a background activity launch: nothing downloads and nothing says so.
   * From Android 14 the request carries a listener instead, and its outcome goes to the app as `download` events.
   */
  private fun downloadModel(intent: Intent) {
    if (Build.VERSION.SDK_INT < 33) return
    downloader?.destroy()
    val r = SpeechRecognizer.createOnDeviceSpeechRecognizer(activity)
    downloader = r
    if (Build.VERSION.SDK_INT < 34) {
      r.triggerModelDownload(intent)
      return
    }
    val report = { state: String, detail: Int?, done: Boolean ->
      Log.i(TAG, "model download for ${intent.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE)}: $state${detail?.let { " ($it)" } ?: ""}")
      emit("download", JSObject().apply {
        put("state", state)
        put("language", intent.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE))
        detail?.let { put(if (state == "progress") "percent" else "code", it) }
      })
      if (done && downloader === r) { r.destroy(); downloader = null }
    }
    r.triggerModelDownload(intent, activity.mainExecutor, object : ModelDownloadListener {
      override fun onProgress(completedPercent: Int) = report("progress", completedPercent, false)
      override fun onSuccess() = report("done", null, true)
      override fun onScheduled() = report("scheduled", null, true)
      override fun onError(error: Int) = report("failed", error, true)
    })
  }

  /**
   * Offline-only recognition reports a language it has no model for as a network or server error (it may not
   * go online) or as an unavailable language.
   */
  private fun noOfflineModel(error: Int): Boolean =
    error == SpeechRecognizer.ERROR_NETWORK || error == SpeechRecognizer.ERROR_NETWORK_TIMEOUT || error == SpeechRecognizer.ERROR_SERVER ||
      (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED) ||
      (Build.VERSION.SDK_INT >= 33 && error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE)

  private fun noOfflineModelMessage(): String {
    val language = lastIntent?.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE) ?: "this language"
    return if (lastDownload != null)
      "The phone has no offline speech model for $language yet. Its download has started; dictation works once it finishes."
    else
      "The phone has no offline speech model for $language. Add it in Android's speech recognition settings, or pick another language under Settings, Dictation."
  }

  /** "en-US" answers for "en-US", and for "en" either way. */
  private fun sameLanguage(a: String, b: String): Boolean =
    a.equals(b, ignoreCase = true) ||
      ((!a.contains('-') || !b.contains('-')) && a.substringBefore('-').equals(b.substringBefore('-'), ignoreCase = true))

  private fun teardown() {
    generation += 1
    probing?.destroy()
    probing = null
    listening = false
    recognizer?.let {
      it.setRecognitionListener(null)
      it.cancel()
      it.destroy()
    }
    recognizer = null
  }

  private fun emit(event: String, payload: JSObject) {
    trigger(event, payload)
  }

  private fun transcript(results: Bundle?, event: String) {
    val texts = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) ?: return
    val text = texts.firstOrNull() ?: return
    val out = JSObject()
    out.put("text", text)
    out.put("alternatives", app.tauri.plugin.JSArray(texts))
    emit(event, out)
  }

  private val listener = object : RecognitionListener {
    override fun onReadyForSpeech(params: Bundle?) { emit("ready", JSObject()) }
    override fun onBeginningOfSpeech() { emit("speaking", JSObject()) }
    override fun onRmsChanged(rmsdB: Float) {
      // Cheap level meter for the mic button; the webview throttles it.
      val out = JSObject(); out.put("rms", rmsdB); emit("level", out)
    }
    override fun onBufferReceived(buffer: ByteArray?) {}
    override fun onEndOfSpeech() { emit("quiet", JSObject()) }
    override fun onError(error: Int) {
      listening = false
      // The on-device recogniser lacks this language's model: fetch it for next time.
      val missingModel = Build.VERSION.SDK_INT >= 33 && error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE
      if (missingModel) lastIntent?.let { intent -> downloadModel(intent) }
      val out = JSObject()
      out.put("code", error)
      out.put("message", when {
        missingModel -> "Downloading the on-device speech model; try again in a minute."
        lastMode == "offline" && noOfflineModel(error) -> noOfflineModelMessage()
        else -> describe(error)
      })
      out.put("retryable", error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)
      emit("error", out)
      emit("end", JSObject().apply { put("cancelled", false) })
    }
    override fun onResults(results: Bundle?) {
      listening = false
      transcript(results, "result")
      emit("end", JSObject().apply { put("cancelled", false) })
    }
    override fun onPartialResults(partialResults: Bundle?) { transcript(partialResults, "partial") }
    override fun onEvent(eventType: Int, params: Bundle?) {}
  }

  private fun describe(error: Int): String = when (error) {
    SpeechRecognizer.ERROR_AUDIO -> "Audio recording error."
    SpeechRecognizer.ERROR_CLIENT -> "Recogniser client error."
    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone permission is missing."
    SpeechRecognizer.ERROR_NETWORK -> "Network error."
    SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Network timeout."
    SpeechRecognizer.ERROR_NO_MATCH -> "Nothing recognised."
    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "The recogniser is busy."
    SpeechRecognizer.ERROR_SERVER -> "Recognition server error."
    SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "No speech heard."
    else -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED) "Language not supported." else "Speech recognition error $error."
  }
}
