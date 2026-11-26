/**
 * Speech-to-text for the composer, behind one interface over two engines.
 * Both recognise on the device: dictation never leaves it.
 *
 * - **native**: the `speech` Tauri plugin (Android's `SpeechRecognizer`): the
 *   on-device recogniser where the phone has one, else the platform's own told
 *   to work offline. The plugin streams interim hypotheses as `partial` events
 *   and the accepted transcript as `result`.
 * - **web**: the browser's Web Speech API in its on-device mode
 *   (`processLocally`; Chrome), for the webapp — only when the user opts in,
 *   and only where the browser can recognise locally. Its ordinary mode sends
 *   the audio to the browser vendor's servers, so it is never used.
 *
 * A backend is chosen once per app run (again when the opt-in changes);
 * `none` keeps the microphone button off the screen rather than showing one
 * that cannot work.
 */
import { errorText } from './error-text';
import { isTauri } from './surface';


export type SpeechEvent =
  | { type: 'ready' }
  | { type: 'partial'; text: string }
  | { type: 'result'; text: string }
  | { type: 'level'; rms: number }
  | { type: 'error'; message: string; retryable: boolean }
  | { type: 'end'; cancelled: boolean };

export interface SpeechAvailability {
  available: boolean;
  onDevice?: boolean;
  /**
   * How recognition runs: `on-device` (a local recogniser), `offline` (the
   * platform recogniser asked to stay offline; phones without an on-device
   * one), `browser-local` (the browser's on-device mode).
   */
  mode?: 'on-device' | 'offline' | 'browser-local';
  /** The language model is not on the device yet but can be downloaded (`prepare`). */
  downloadable?: boolean;
  /** It is being downloaded. */
  downloading?: boolean;
  reason?: string;
}

export interface StartOptions {
  /** BCP-47 tag, e.g. `en-US`; the device default when absent. */
  language?: string;
}

export interface SpeechBackend {
  readonly kind: 'native' | 'web' | 'none';
  availability(): Promise<SpeechAvailability>;
  /** Start listening; events arrive on `onEvent` until an `end`. */
  start(options: StartOptions, onEvent: (event: SpeechEvent) => void): Promise<void>;
  /** Stop the audio and let the engine deliver what it heard. */
  stop(): Promise<void>;
  /** Drop everything without a result. */
  cancel(): Promise<void>;
  /** Download what recognition in `language` needs, where that is possible. */
  prepare?(language?: string): Promise<boolean>;
}

/** The two Tauri calls the native backend needs, injectable for tests. */
export interface TauriBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  addPluginListener(
    plugin: string,
    event: string,
    cb: (payload: unknown) => void,
  ): Promise<{ unregister(): Promise<void> }>;
}

const NATIVE_EVENTS = ['ready', 'partial', 'result', 'level', 'error', 'end'] as const;

/** The Tauri plugin. Listeners are registered once and kept for the app's life. */
export function createNativeBackend(bridge: TauriBridge): SpeechBackend {
  let sink: ((event: SpeechEvent) => void) | undefined;
  let listening: Promise<void> | undefined;

  const listen = (): Promise<void> => {
    listening ??= Promise.all(
      NATIVE_EVENTS.map((name) =>
        bridge.addPluginListener('speech', name, (payload) => {
          const event = nativeEvent(name, payload);
          if (event) sink?.(event);
          if (event?.type === 'end') sink = undefined;
        }),
      ),
    ).then(() => undefined);
    return listening;
  };

  return {
    kind: 'native',
    async availability() {
      try {
        const a = await bridge.invoke<SpeechAvailability>('plugin:speech|is_available');
        return { available: Boolean(a?.available), onDevice: a?.onDevice, mode: a?.mode ?? (a?.onDevice ? 'on-device' : 'offline'), reason: a?.reason };
      } catch (err) {
        return { available: false, reason: errorText(err) };
      }
    },
    async start(options, onEvent) {
      await listen();
      sink = onEvent;
      try {
        await bridge.invoke('plugin:speech|start', {
          language: options.language,
          partialResults: true,
          preferOnDevice: true,
          // Never a cloud recogniser: without an on-device one, the platform's is told to stay offline.
          requireLocal: true,
        });
      } catch (err) {
        sink = undefined;
        // Cancelled before listening began (the user left, the app paused):
        // the plugin has already sent `end`, so there is nothing to report.
        if ((err as { code?: unknown } | null)?.code === 'cancelled') return;
        throw err;
      }
    },
    async stop() {
      await bridge.invoke('plugin:speech|stop');
    },
    async cancel() {
      sink = undefined;
      await bridge.invoke('plugin:speech|cancel');
    },
  };
}

function nativeEvent(name: (typeof NATIVE_EVENTS)[number], payload: unknown): SpeechEvent | undefined {
  const p = (payload ?? {}) as Record<string, unknown>;
  switch (name) {
    case 'ready':
      return { type: 'ready' };
    case 'partial':
    case 'result':
      return typeof p.text === 'string' ? { type: name, text: p.text } : undefined;
    case 'level':
      return typeof p.rms === 'number' ? { type: 'level', rms: p.rms } : undefined;
    case 'error':
      return {
        type: 'error',
        message: typeof p.message === 'string' ? p.message : 'Speech recognition error',
        retryable: p.retryable === true,
      };
    case 'end':
      return { type: 'end', cancelled: p.cancelled === true };
  }
}

// ---- Web Speech API ---------------------------------------------------

interface WebRecognitionResult {
  isFinal: boolean;
  0: { transcript: string };
}
interface WebRecognitionEvent {
  resultIndex: number;
  results: ArrayLike<WebRecognitionResult>;
}
interface WebRecognition {
  lang: string;
  /** The on-device mode (current Chrome). */
  processLocally?: boolean;
  /** The same, in the API's first shape. */
  mode?: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((e: WebRecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type LocalAvailability = 'unavailable' | 'downloadable' | 'downloading' | 'available';
/** The constructor's static methods for on-device recognition, in both of the API's shapes. */
interface WebRecognitionStatics {
  available?(options: { langs: string[]; processLocally: boolean }): Promise<LocalAvailability>;
  install?(options: { langs: string[]; processLocally: boolean }): Promise<boolean>;
  availableOnDevice?(lang: string): Promise<LocalAvailability>;
  installOnDevice?(lang: string): Promise<boolean>;
}
type WebRecognitionCtor = (new () => WebRecognition) & WebRecognitionStatics;

/** Whether this browser can recognise `language` on the device: `unsupported` when it has no such mode at all. */
export async function webLocalAvailability(ctor: WebRecognitionCtor, language: string): Promise<LocalAvailability | 'unsupported'> {
  try {
    if (ctor.available) return await ctor.available({ langs: [language], processLocally: true });
    if (ctor.availableOnDevice) return await ctor.availableOnDevice(language);
  } catch {
    return 'unavailable';
  }
  return 'unsupported';
}

/** The language a web recogniser listens in when none is set: the browser's. */
function browserLanguage(language?: string): string {
  return language || (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
}

function webRecognitionCtor(): WebRecognitionCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { SpeechRecognition?: WebRecognitionCtor; webkitSpeechRecognition?: WebRecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

/** The browser's recogniser in its on-device mode; see webLocalAvailability. */
export function createWebBackend(ctor: WebRecognitionCtor, defaultLanguage?: string): SpeechBackend {
  let current: WebRecognition | undefined;
  return {
    kind: 'web',
    async availability() {
      const state = await webLocalAvailability(ctor, browserLanguage(defaultLanguage));
      if (state === 'available') return { available: true, onDevice: true, mode: 'browser-local' };
      if (state === 'downloadable') return { available: false, downloadable: true, mode: 'browser-local', reason: 'The speech model for this language is not on the device yet.' };
      if (state === 'downloading') return { available: false, downloading: true, mode: 'browser-local', reason: 'The speech model is downloading.' };
      return {
        available: false,
        reason: state === 'unsupported'
          ? 'This browser can only recognise speech on its vendor\'s servers, so dictation stays off. Chrome 139 or later recognises on the device.'
          : 'This browser cannot recognise this language on the device.',
      };
    },
    async prepare(language) {
      const lang = browserLanguage(language ?? defaultLanguage);
      if (ctor.install) return ctor.install({ langs: [lang], processLocally: true });
      if (ctor.installOnDevice) return ctor.installOnDevice(lang);
      return false;
    },
    async start(options, onEvent) {
      if (!ctor.available && !ctor.availableOnDevice) {
        throw new Error('This browser cannot recognise speech on the device.');
      }
      current?.abort();
      const r = new ctor();
      current = r;
      r.lang = browserLanguage(options.language ?? defaultLanguage);
      // On the device only: the default mode streams the audio to a server.
      if (ctor.available) r.processLocally = true;
      else r.mode = 'ondevice-only';
      r.continuous = false;
      r.interimResults = true;
      let cancelled = false;
      let finalText = '';
      r.onstart = () => onEvent({ type: 'ready' });
      r.onresult = (e) => {
        let interim = '';
        for (let i = 0; i < e.results.length; i++) {
          const res = e.results[i];
          if (res.isFinal) finalText += res[0].transcript;
          else interim += res[0].transcript;
        }
        if (interim) onEvent({ type: 'partial', text: (finalText + interim).trim() });
      };
      r.onerror = (e) => {
        if (e.error === 'aborted') {
          cancelled = true;
          return;
        }
        onEvent({
          type: 'error',
          message: `Speech recognition error: ${e.error}`,
          retryable: e.error === 'no-speech',
        });
      };
      r.onend = () => {
        if (current === r) current = undefined;
        if (!cancelled && finalText.trim()) onEvent({ type: 'result', text: finalText.trim() });
        onEvent({ type: 'end', cancelled });
      };
      r.start();
    },
    async stop() {
      current?.stop();
    },
    async cancel() {
      current?.abort();
    },
  };
}

export const noSpeech: SpeechBackend = {
  kind: 'none',
  async availability() {
    return { available: false, reason: 'No speech recognition on this device.' };
  },
  async start() {
    throw new Error('No speech recognition on this device.');
  },
  async stop() {},
  async cancel() {},
};

/**
 * Pick the engine for this run: the plugin inside the Tauri shell when it
 * reports a recogniser; else, when the user opted in, the browser's in its
 * on-device mode; else none.
 */
export async function detectSpeechBackend(options: { webOptIn?: boolean; language?: string } = {}): Promise<SpeechBackend> {
  if (isTauri()) {
    try {
      const core = await import('@tauri-apps/api/core');
      const native = createNativeBackend({
        invoke: (cmd, args) => core.invoke(cmd, args),
        addPluginListener: (plugin, event, cb) => core.addPluginListener(plugin, event, cb),
      });
      if ((await native.availability()).available) return native;
    } catch {
      // No plugin on this build; fall through to the browser engine.
    }
  }
  if (!options.webOptIn) return noSpeech;
  const ctor = webRecognitionCtor();
  return ctor ? createWebBackend(ctor, options.language) : noSpeech;
}

/** Whether this browser has a speech recogniser at all (the opt-in is only offered where it does). */
export function hasWebRecognition(): boolean {
  return webRecognitionCtor() !== undefined;
}

/** Dictated `addition` after `text`, with one space between them when `text` does not already end in one. */
export function appendDictation(text: string, addition: string): string {
  return text && !text.endsWith(' ') ? `${text} ${addition}` : `${text}${addition}`;
}
