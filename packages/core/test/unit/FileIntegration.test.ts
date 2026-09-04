
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

class TestExecutor extends BaseLLMExecutor {
    execute(): Promise<Response> { return Promise.resolve({ content: '' }); }
    registerToolResponse(): Promise<Response> { return Promise.resolve({ content: '' }); }
    toResponse(): Promise<Response> { return Promise.resolve({ content: '' }); }
    executeStreaming(): Promise<Response> { return Promise.resolve({ content: '' }); }
}

describe('File Handling Integration', () => {
    let executor: BaseLLMExecutor;

    beforeAll(() => {
        executor = new TestExecutor();
    });

    it('should add files to executor and include in prompt', async () => {
        // Add files
        await executor.addFile('test1.txt', 'File content 1');
        await executor.addFile('test2.txt', 'File content 2');
        
        // Verify files are listed
        expect(executor.listFiles()).toEqual(['test1.txt', 'test2.txt']);
        
        // Verify files in system prompt
        const prompt = executor.getSystemPrompt()!;
        expect(prompt).toContain('File: test1.txt');
        expect(prompt).toContain('File content 1');
        expect(prompt).toContain('File: test2.txt');
        expect(prompt).toContain('File content 2');
    });

    it('should handle file operations via IPC', async () => {
        // This would require a full Electron app test - we'll mock the main process
        // In a real test, we would use Spectron or similar to test IPC
        const mockAgent = {
            getExecutor: () => executor,
        };
        
        // Mock main process handler
        const mockHandler = async ({ fileName, content }: { sessionId: string, fileName: string, content: string }) => {
            if (mockAgent) {
                await mockAgent.getExecutor().addFile(fileName, content);
                return { success: true };
            }
            return { success: false };
        };
        
        // Call handler
        const result = await mockHandler({
            sessionId: 'test-session',
            fileName: 'ipc-test.txt',
            content: 'IPC content'
        });
        
        // Verify results
        expect(result.success).toBe(true);
        expect(executor.listFiles()).toContain('ipc-test.txt');
        expect(executor.getSystemPrompt()).toContain('IPC content');
    });
});
