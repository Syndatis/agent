import { describe, expect, test } from 'vitest';

import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import GeminiLLMExecutor from '../../src/classes/GeminiLLMExecutor';
import type { Message, MessageAttachments } from '../../src/classes/LLMExecutor';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor';

const IMG = { data: 'QkFTRTY0', mimeType: 'image/png' };
const CLIP = { data: 'UklGRgAAAAA=', mimeType: 'audio/wav' };

/** A concrete executor that records what the gate handed to the provider. */
class RecordingExecutor extends BaseLLMExecutor {
  lastPrompt = '';
  lastAttachments: MessageAttachments | undefined;
  calls = 0;
  protected async performExecute(prompt: string, attachments?: MessageAttachments) {
    this.calls++;
    this.lastPrompt = prompt;
    this.lastAttachments = attachments;
    return { content: 'ok' };
  }
}

describe('the modality gate (BaseLLMExecutor)', () => {
  test('attachments pass through untouched when no modalities are recorded', async () => {
    const exec = new RecordingExecutor();
    await exec.execute('look', { images: [IMG], audio: [CLIP] });
    expect(exec.lastPrompt).toBe('look');
    expect(exec.lastAttachments).toEqual({ images: [IMG], audio: [CLIP] });
  });

  test('image:false strips images and appends a note; audio survives', async () => {
    const exec = new RecordingExecutor();
    exec.setModalities({ image: false, probedAt: '2026-10-05T00:00:00Z', source: 'probe' });
    await exec.execute('look', { images: [IMG, IMG], audio: [CLIP] });
    expect(exec.lastAttachments).toEqual({ audio: [CLIP] });
    expect(exec.lastPrompt).toContain('2 image(s) were attached');
    expect(exec.lastPrompt).toContain('does not support image input');
  });

  test('audio:false strips audio and appends a note', async () => {
    const exec = new RecordingExecutor();
    exec.setModalities({ audio: false });
    await exec.execute('listen', { audio: [CLIP] });
    expect(exec.lastAttachments).toBeUndefined();
    expect(exec.lastPrompt).toContain('1 audio clip(s) were attached');
  });

  test('an image-only message with everything gated keeps the note as the whole prompt', async () => {
    const exec = new RecordingExecutor();
    exec.setModalities({ image: false, audio: false });
    await exec.execute('', { images: [IMG], audio: [CLIP] });
    expect(exec.lastAttachments).toBeUndefined();
    expect(exec.lastPrompt).toMatch(/^\[1 image\(s\) were attached/);
    expect(exec.lastPrompt).toContain('1 audio clip(s)');
  });

  test('executeStreaming threads attachments through the same gate', async () => {
    class StreamingRecordingExecutor extends RecordingExecutor {
      protected async performExecuteStreaming(
        prompt: string,
        _chunkHandler: (chunk: { delta: string }) => void,
        attachments?: MessageAttachments,
      ) {
        this.lastPrompt = prompt;
        this.lastAttachments = attachments;
        return { content: 'ok' };
      }
    }
    const exec = new StreamingRecordingExecutor();
    await exec.executeStreaming('hi', () => {}, { images: [IMG] });
    expect(exec.lastAttachments).toEqual({ images: [IMG] });
  });
});

describe('provider converters render user attachments', () => {
  test('OpenAI: user images AND audio become a multimodal content array', () => {
    const exec = new OpenAILLMExecutor('test-key-not-used');
    const out = (exec as unknown as { convertMessagesToOpenAIFormat: (m: Message[]) => any[] }).convertMessagesToOpenAIFormat([
      { role: 'user', content: 'what is this?', images: [IMG], audio: [CLIP] },
    ]);
    expect(Array.isArray(out[0].content)).toBe(true);
    expect(out[0].content[0]).toEqual({ type: 'text', text: 'what is this?' });
    expect(out[0].content[1]).toEqual({ type: 'image_url', image_url: { url: `data:image/png;base64,${IMG.data}` } });
    expect(out[0].content[2]).toEqual({ type: 'input_audio', input_audio: { data: CLIP.data, format: 'wav' } });
  });

  test('OpenAI: audio/mpeg maps to the mp3 format', () => {
    const exec = new OpenAILLMExecutor('test-key-not-used');
    const out = (exec as unknown as { convertMessagesToOpenAIFormat: (m: Message[]) => any[] }).convertMessagesToOpenAIFormat([
      { role: 'user', content: '', audio: [{ data: 'X', mimeType: 'audio/mpeg' }] },
    ]);
    // An empty text part is omitted; the audio part stands alone.
    expect(out[0].content).toEqual([{ type: 'input_audio', input_audio: { data: 'X', format: 'mp3' } }]);
  });

  test('OpenAI: a plain text user message is unchanged', () => {
    const exec = new OpenAILLMExecutor('test-key-not-used');
    const out = (exec as unknown as { convertMessagesToOpenAIFormat: (m: Message[]) => any[] }).convertMessagesToOpenAIFormat([
      { role: 'user', content: 'plain' },
    ]);
    expect(out[0].content).toBe('plain');
  });

  test('Gemini: user audio becomes an inlineData part beside the text', () => {
    const exec = new GeminiLLMExecutor('test-key-not-used');
    const out = (exec as unknown as { convertMessagesToGeminiFormat: (m: Message[]) => any[] }).convertMessagesToGeminiFormat([
      { role: 'user', content: 'transcribe', images: [IMG], audio: [CLIP] },
    ]);
    expect(out[0].role).toBe('user');
    expect(out[0].parts[0]).toEqual({ text: 'transcribe' });
    expect(out[0].parts[1]).toEqual({ inlineData: { mimeType: 'image/png', data: IMG.data } });
    expect(out[0].parts[2]).toEqual({ inlineData: { mimeType: 'audio/wav', data: CLIP.data } });
  });

  test('Anthropic: user images become image blocks; audio is not a supported input', () => {
    const exec = new AnthropicLLMExecutor('test-key-not-used');
    const out = (exec as unknown as { convertMessagesToAnthropicFormat: (m: Message[]) => any[] }).convertMessagesToAnthropicFormat([
      { role: 'user', content: 'what is this?', images: [IMG], audio: [CLIP] },
    ]);
    const userTurn = out.find((m) => m.role === 'user');
    expect(userTurn.content[0]).toEqual({ type: 'text', text: 'what is this?' });
    expect(userTurn.content[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: IMG.data },
    });
    // Anthropic's Messages API has no audio input — the clip is not rendered.
    expect(userTurn.content.some((b: { type: string }) => b.type === 'audio')).toBe(false);
  });
});
