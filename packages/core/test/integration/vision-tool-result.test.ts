import 'dotenv/config';
import zlib from 'node:zlib';

import { describe, expect, it, beforeAll } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory';
import type { LLMExecutor, Response, Tool } from '../../src/classes/LLMExecutor';
import type { StateGraphConfig } from '../../src/types/state-machine';
import {
  getTestTimeout,
  requireTestExecutor,
  shouldRunIntegrationTests,
} from '../helpers/testConnectionHelper';

/**
 * End-to-end check that an image returned by a TOOL actually reaches the
 * model as vision input. This is the path a screenshot-driven
 * collection workflow relies on: Playwright's browser_take_screenshot returns an image block,
 * and the model must SEE it to verify the month / read the page.
 *
 * Deterministic by construction: the mock tool returns a solid-colour PNG
 * and we ask the model for the dominant colour. No real screenshot needed.
 *
 * Gated on TEST_CONNECTION_ID (a real, VISION-CAPABLE connection in
 * ~/.synagent/connections/). Skips cleanly otherwise.
 */

/** Minimal dependency-free solid-colour PNG encoder (RGB, no filter). */
function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(2, 9); // colour type 2 = truecolour RGB
  ihdr.writeUInt8(0, 10); // compression
  ihdr.writeUInt8(0, 11); // filter
  ihdr.writeUInt8(0, 12); // interlace

  const row = Buffer.concat([
    Buffer.from([0]), // filter type 0 (none) per scanline
    Buffer.concat(Array.from({ length: width }, () => Buffer.from(rgb))),
  ]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const idat = zlib.deflateSync(raw);

  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

describe.runIf(shouldRunIntegrationTests())('vision tool results reach the model', () => {
  let executor: LLMExecutor;

  beforeAll(async () => {
    executor = await requireTestExecutor();
  });

  it(
    'the model can describe an image a tool returned (solid red PNG)',
    async () => {
      const exec = executor;

      // 512x512: a conventional size so the model's vision preprocessor
      // (mmproj/CLIP) doesn't hit a too-small-image edge case. Still tiny
      // in bytes (flat colour → deflate crushes it).
      const redPngBase64 = makeSolidPng(512, 512, [220, 20, 20]).toString('base64');
      let toolCalled = false;

      exec.clearTools();
      exec.setAutoPerformTool(true);
      exec.addTool({
        name: 'take_screenshot',
        description: 'Capture a screenshot of the current page and return it as an image.',
        parameters: [],
        executor: async () => {
          toolCalled = true;
          // Same shape the MCP layer produces for an image-bearing result.
          return { content: 'Screenshot captured.', images: [{ data: redPngBase64, mimeType: 'image/png' }] };
        },
      });

      const response: Response = await exec.execute(
        'Call the take_screenshot tool. Then look at the screenshot image you receive and reply with ' +
          'ONLY the single dominant colour word you see (e.g. "red", "blue", "green").',
      );

      console.log('[vision test] tool called:', toolCalled, '| response:', JSON.stringify(response.content));
      expect(toolCalled).toBe(true);
      expect(response.content).toBeTruthy();
      // The model must have actually SEEN the image to answer this.
      expect(response.content.toLowerCase()).toMatch(/red/);
    },
    getTestTimeout(),
  );
});

/**
 * The same vision path, but exercised THROUGH a StateMachineAgent workflow
 * — proving a tool returning an image inside a workflow node reaches the
 * model. A `take_screenshot` node-tool returns a solid GREEN image; the
 * model must look at it and report the colour via a second tool. We assert
 * on the captured colour (proof of vision) and that the workflow reached
 * its End state.
 */
describe.runIf(shouldRunIntegrationTests())('vision works inside a StateMachineAgent workflow', () => {
  let executor: LLMExecutor;

  beforeAll(async () => {
    executor = await requireTestExecutor();
  });

  it(
    'a workflow node tool returns an image and the model uses it',
    async () => {
      // Green, distinct from the bare-executor test's red — and not the
      // default a model would "guess" for a generic screenshot.
      const greenPngBase64 = makeSolidPng(512, 512, [20, 170, 60]).toString('base64');
      let screenshotCalled = false;
      let capturedColor = '';

      const screenshotTool: Tool = {
        name: 'take_screenshot',
        description: 'Capture a screenshot of the current page and return it as an image.',
        parameters: [],
        executor: async () => {
          screenshotCalled = true;
          return { content: 'Screenshot captured.', images: [{ data: greenPngBase64, mimeType: 'image/png' }] };
        },
      };
      const recordColorTool: Tool = {
        name: 'record_color',
        description: 'Record the single dominant colour word you see in the screenshot.',
        parameters: [{ name: 'color', type: 'string', description: 'one lowercase colour word', required: true }],
        executor: async (args: Record<string, unknown>) => {
          capturedColor = String(args.color ?? '');
          return 'recorded';
        },
      };

      const config: StateGraphConfig = {
        name: 'VisionWorkflowTest',
        version: '1.0.0',
        initialState: 'inspect',
        states: [
          {
            type: 'SimpleTask',
            name: 'inspect',
            description: 'Inspect a screenshot and report its colour',
            prompt:
              'Do these steps strictly in order: (1) call the take_screenshot tool; (2) look at the screenshot image you receive; ' +
              '(3) call record_color with the single dominant colour word you see; (4) call the finish transition.',
            abilities: [],
            transitions: [
              { name: 'finish', target: 'end', llmVisible: true, description: 'Finish once the colour is recorded.' },
            ],
          },
          { type: 'End', name: 'end', description: 'Done', successMessage: 'Inspection complete.' },
        ],
      };

      const factory = new StateBasedAgentFactory();
      const agent = factory.createAgent(config, { executor, tools: [screenshotTool, recordColorTool] });

      await agent.execute();

      console.log(
        '[workflow vision test] screenshot called:',
        screenshotCalled,
        '| recorded colour:',
        JSON.stringify(capturedColor),
        '| final state:',
        agent.getCurrentState(),
      );
      expect(screenshotCalled).toBe(true);
      // The model could only record "green" by actually SEEING the image
      // the node-tool returned.
      expect(capturedColor.toLowerCase()).toMatch(/green/);
      expect(agent.getCurrentState()).toBe('end');
    },
    getTestTimeout(),
  );
});
