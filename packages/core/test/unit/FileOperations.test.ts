import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

class MockExecutor extends BaseLLMExecutor {
    execute(): Promise<Response> { return Promise.resolve({ content: '' }); }
    registerToolResponse(): Promise<Response> { return Promise.resolve({ content: '' }); }
    toResponse(): Promise<Response> { return Promise.resolve({ content: '' }); }
    executeStreaming(): Promise<Response> { return Promise.resolve({ content: '' }); }
}

describe('BaseLLMExecutor File Operations', () => {
    it('should add and list files', async () => {
        const executor = new MockExecutor();
        await executor.addFile('test.txt', 'file content');
        expect(executor.listFiles()).toEqual(['test.txt']);
    });

    it('should include files in system prompt', async () => {
        const executor = new MockExecutor();
        executor.setSystemPrompt('Base prompt');
        await executor.addFile('test.txt', 'file content');
        
        const prompt = executor.getSystemPrompt()!;
        expect(prompt).toContain('Base prompt');
        expect(prompt).toContain('File: test.txt');
        expect(prompt).toContain('file content');
    });

    it('should remove files', async () => {
        const executor = new MockExecutor();
        await executor.addFile('test1.txt', 'content1');
        await executor.addFile('test2.txt', 'content2');
        executor.removeFile('test1.txt');
        expect(executor.listFiles()).toEqual(['test2.txt']);
    });

    it('should set and clear files', () => {
        const executor = new MockExecutor();
        executor.setFiles({
            'a.txt': 'A',
            'b.txt': 'B'
        });
        expect(executor.listFiles()).toEqual(['a.txt', 'b.txt']);
        
        executor.clearFiles();
        expect(executor.listFiles()).toEqual([]);
    });
});
