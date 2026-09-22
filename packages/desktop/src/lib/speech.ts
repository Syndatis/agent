/**
 * Speech-to-text for the composer, behind one interface over two engines:
 *
 * - **native**: the `speech` Tauri plugin (Android's `SpeechRecognizer`,
 *   on-device where the OS offers it). The plugin streams interim
 *   hypotheses as `partial` events and the accepted transcript as `result`.
 * - **web**: the browser's Web Speech API, where present (Chrome, Safari),
 *   for the server-hosted webapp on a phone.
 *
 * A backend is chosen once per app run; `none` keeps the microphone button
 * off the screen rather than showing one that cannot work.
 */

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
        return { available: Boolean(a?.available), onDevice: a?.onDevice, reason: a?.reason };
      } catch (err) {
        return { available: false, reason: err instanceof Error ? err.message : String(err) };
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
        });
      } catch (err) {
        sink = undefined;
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
type WebRecognitionCtor = new () => WebRecognition;

function webRecognitionCtor(): WebRecognitionCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { SpeechRecognition?: WebRecognitionCtor; webkitSpeechRecognition?: WebRecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export function createWebBackend(ctor: WebRecognitionCtor): SpeechBackend {
  let current: WebRecognition | undefined;
  return {
    kind: 'web',
    async availability() {
      return { available: true, onDevice: false };
    },
    async start(options, onEvent) {
      current?.abort();
      const r = new ctor();
      current = r;
      if (options.language) r.lang = options.language;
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
 * reports a recogniser, else the browser's, else none.
 */
export async function detectSpeechBackend(): Promise<SpeechBackend> {
  const tauri = (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined;
  if (tauri) {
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
  const ctor = webRecognitionCtor();
  return ctor ? createWebBackend(ctor) : noSpeech;
}
