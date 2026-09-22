/**
 * The two speech engines behind one interface. The native one is driven
 * through a fake Tauri bridge that records invokes and lets the test fire
 * plugin events; the web one through a fake SpeechRecognition class.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  createNativeBackend,
  createWebBackend,
  noSpeech,
  type SpeechEvent,
  type TauriBridge,
} from '../../src/lib/speech';

function fakeBridge(available = true) {
  const invokes: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  const bridge: TauriBridge = {
    invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
      invokes.push({ command, args });
      if (command === 'plugin:speech|is_available') {
        return { available, onDevice: available, reason: available ? undefined : 'none' };
      }
      return undefined;
    }) as TauriBridge['invoke'],
    addPluginListener: vi.fn(async (_plugin: string, event: string, cb: (payload: unknown) => void) => {
      listeners.set(event, cb);
      return { unregister: async () => {} };
    }),
  };
  return { bridge, invokes, fire: (event: string, payload: unknown) => listeners.get(event)?.(payload) };
}

describe('native backend', () => {
  it('reports what the plugin reports', async () => {
    expect(await createNativeBackend(fakeBridge(true).bridge).availability()).toMatchObject({ available: true, onDevice: true });
    expect(await createNativeBackend(fakeBridge(false).bridge).availability()).toMatchObject({ available: false });
  });

  it('starts the recogniser with the language and streams its events until the end', async () => {
    const f = fakeBridge();
    const backend = createNativeBackend(f.bridge);
    const events: SpeechEvent[] = [];
    await backend.start({ language: 'pl-PL' }, (e) => events.push(e));

    expect(f.invokes.at(-1)).toEqual({
      command: 'plugin:speech|start',
      args: { language: 'pl-PL', partialResults: true, preferOnDevice: true },
    });
    // All six listeners registered exactly once, before the start.
    expect(f.bridge.addPluginListener).toHaveBeenCalledTimes(6);

    f.fire('ready', {});
    f.fire('partial', { text: 'hello wor' });
    f.fire('level', { rms: 3 });
    f.fire('result', { text: 'hello world', alternatives: ['hello world'] });
    f.fire('end', { cancelled: false });
    // Nothing after the end reaches the old sink.
    f.fire('partial', { text: 'stale' });

    expect(events).toEqual([
      { type: 'ready' },
      { type: 'partial', text: 'hello wor' },
      { type: 'level', rms: 3 },
      { type: 'result', text: 'hello world' },
      { type: 'end', cancelled: false },
    ]);

    // A second dictation reuses the listeners.
    await backend.start({}, (e) => events.push(e));
    expect(f.bridge.addPluginListener).toHaveBeenCalledTimes(6);
    f.fire('error', { message: 'No speech heard.', retryable: true });
    expect(events.at(-1)).toEqual({ type: 'error', message: 'No speech heard.', retryable: true });
  });

  it('forwards stop and cancel to the plugin', async () => {
    const f = fakeBridge();
    const backend = createNativeBackend(f.bridge);
    await backend.stop();
    await backend.cancel();
    expect(f.invokes.map((i) => i.command)).toEqual(['plugin:speech|stop', 'plugin:speech|cancel']);
  });

  it('drops the sink when the start itself fails', async () => {
    const f = fakeBridge();
    (f.bridge.invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (command === 'plugin:speech|start') throw new Error('Microphone permission was denied.');
      return undefined;
    });
    const backend = createNativeBackend(f.bridge);
    const events: SpeechEvent[] = [];
    await expect(backend.start({}, (e) => events.push(e))).rejects.toThrow('denied');
    f.fire('partial', { text: 'x' });
    expect(events).toEqual([]);
  });
});

describe('web backend', () => {
  class FakeRecognition {
    static instances: FakeRecognition[] = [];
    lang = '';
    continuous = true;
    interimResults = false;
    onstart: (() => void) | null = null;
    onresult: ((e: any) => void) | null = null;
    onerror: ((e: { error: string }) => void) | null = null;
    onend: (() => void) | null = null;
    started = false;
    aborted = false;
    constructor() {
      FakeRecognition.instances.push(this);
    }
    start() {
      this.started = true;
      this.onstart?.();
    }
    stop() {
      this.onend?.();
    }
    abort() {
      this.aborted = true;
      this.onerror?.({ error: 'aborted' });
      this.onend?.();
    }
  }

  it('turns interim and final results into partial and result events', async () => {
    FakeRecognition.instances = [];
    const backend = createWebBackend(FakeRecognition as any);
    const events: SpeechEvent[] = [];
    await backend.start({ language: 'en-GB' }, (e) => events.push(e));
    const r = FakeRecognition.instances[0];
    expect(r.lang).toBe('en-GB');
    expect(r.interimResults).toBe(true);
    expect(r.continuous).toBe(false);

    r.onresult?.({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: 'open the ' } }] });
    r.onresult?.({
      resultIndex: 0,
      results: [
        { isFinal: true, 0: { transcript: 'open the ' } },
        { isFinal: false, 0: { transcript: 'file' } },
      ],
    });
    await backend.stop();

    expect(events).toEqual([
      { type: 'ready' },
      { type: 'partial', text: 'open the' },
      { type: 'partial', text: 'open the file' },
      { type: 'result', text: 'open the' },
      { type: 'end', cancelled: false },
    ]);
  });

  it('reports a cancel as a cancelled end with no result', async () => {
    FakeRecognition.instances = [];
    const backend = createWebBackend(FakeRecognition as any);
    const events: SpeechEvent[] = [];
    await backend.start({}, (e) => events.push(e));
    FakeRecognition.instances[0].onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'never' } }] });
    await backend.cancel();
    expect(events).toEqual([{ type: 'ready' }, { type: 'end', cancelled: true }]);
  });
});

describe('no backend', () => {
  it('is unavailable and refuses to start', async () => {
    expect((await noSpeech.availability()).available).toBe(false);
    await expect(noSpeech.start({}, () => {})).rejects.toThrow();
  });
});
