package com.syndatis.speech

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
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

private const val MICROPHONE = "microphone"

@InvokeArg
class StartArgs {
  /** BCP-47 tag, e.g. "en-US"; the device default when absent. */
  var language: String? = null
  /** Stream interim hypotheses as `partial` events. */
  var partialResults: Boolean = true
  /** Prefer the on-device recogniser where the OS offers one (Android 12+). */
  var preferOnDevice: Boolean = true
}

/**
 * Speech-to-text on the platform's `SpeechRecognizer`.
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

  @Command
  fun isAvailable(invoke: Invoke) {
    val available = SpeechRecognizer.isRecognitionAvailable(activity)
    val onDevice = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
      SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)
    val out = JSObject()
    out.put("available", available)
    out.put("onDevice", onDevice)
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
    activity.runOnUiThread { if (listening) { teardown(); emit("end", JSObject().apply { put("cancelled", true) }) } }
  }

  override fun onDestroy(activity: AppCompatActivity) {
    activity.runOnUiThread { teardown() }
  }

  private fun begin(invoke: Invoke) {
    val args = invoke.parseArgs(StartArgs::class.java)
    activity.runOnUiThread {
      if (!SpeechRecognizer.isRecognitionAvailable(activity)) {
        invoke.reject("No speech recognition service is installed on this device.", "unavailable")
        return@runOnUiThread
      }
      teardown()
      val onDevice = args.preferOnDevice &&
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)
      val r = if (onDevice) SpeechRecognizer.createOnDeviceSpeechRecognizer(activity)
              else SpeechRecognizer.createSpeechRecognizer(activity)
      r.setRecognitionListener(listener)
      recognizer = r
      val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, args.partialResults)
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, activity.packageName)
        args.language?.let { putExtra(RecognizerIntent.EXTRA_LANGUAGE, it) }
      }
      listening = true
      r.startListening(intent)
      val out = JSObject()
      out.put("onDevice", onDevice)
      invoke.resolve(out)
    }
  }

  private fun teardown() {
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
      val out = JSObject()
      out.put("code", error)
      out.put("message", describe(error))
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
