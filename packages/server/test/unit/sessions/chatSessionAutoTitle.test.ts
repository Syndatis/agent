/**
 * The automatic title names an untitled chat once per loaded session. A title
 * the chat starts with (typed at creation, or stored and resumed) must survive
 * it: "Tool chat" was renamed after about ten steps, and a hand rename came back
 * as an automatic title once the chat was unloaded and resumed.
 */
import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';

vi.mock('../../../src/services/chat-title.js', () => ({
  generateChatTitle: vi.fn(async () => 'Generated title'),
}));

const { generateChatTitle } = await import('../../../src/services/chat-title.js');

const executor = () => ({
  executeStreaming: vi.fn().mockResolvedValue({ content: 'ok' }),
  setSystemPrompt: vi.fn(), interrupt: vi.fn(), clearInterrupt: vi.fn(), setInstrumentation: vi.fn(),
  getMessages: vi.fn(() => []), getTool: vi.fn(), addTool: vi.fn(), removeTool: vi.fn(),
}) as any;

type Titled = { maybeAutoTitle(): Promise<void>; currentTitle?: string };

describe('automatic chat titles', () => {
  beforeEach(() => vi.mocked(generateChatTitle).mockClear());

  test('a chat created or resumed with a title keeps it', async () => {
    const session = new ChatSession('titled', executor(), new SSEStreamInstrumentation(), { title: 'Tool chat' });
    await (session as unknown as Titled).maybeAutoTitle();
    expect(generateChatTitle).not.toHaveBeenCalled();
    expect((session as unknown as Titled).currentTitle).toBe('Tool chat');
  });

  test('an untitled chat is named once', async () => {
    const session = new ChatSession('untitled', executor(), new SSEStreamInstrumentation(), { title: '  ' });
    await (session as unknown as Titled).maybeAutoTitle();
    await (session as unknown as Titled).maybeAutoTitle();
    expect(generateChatTitle).toHaveBeenCalledTimes(1);
    expect((session as unknown as Titled).currentTitle).toBe('Generated title');
  });
});
