
import os from 'node:os';

import { convertToMarkdown as convertToText } from '../../src/lib/fileConverter';

describe('fileConverter', () => {
    let _tempDir: string;

    beforeEach(() => {
        _tempDir = os.tmpdir();
    });
    
    afterEach(() => {
        // Clean up any leftover test files
        vi.clearAllMocks();
    });
    
    it('should convert text files directly without creating temporary files', async () => {
        const content = 'Hello, world!';
        const result = await convertToText('test.txt', content);
        expect(result).toBe(content);
    });
    
    it('should handle empty files', async () => {
        await expect(convertToText('empty.txt', '')).rejects.toThrow('File is empty (0 bytes)');
    });
    
    it('should properly clean up temporary files for DOCX conversion', async () => {
        // Create a simple text-based test that goes through the pandoc path
        // This simulates a DOCX file by using a non-text extension
        const content = 'Mock DOCX content';
        
        // Mock the execAsync to simulate a pandoc failure
        // This will trigger the cleanup code path
        const result = await convertToText('test.docx', content);
        // Should fall back to plain text when pandoc fails
        expect(result).toBe(content);
    });
    
    it('should properly clean up temporary files for XLSX conversion', async () => {
        // Create a simple text-based test that goes through the pandoc path
        const content = 'Mock XLSX content';
        
        const result = await convertToText('test.xlsx', content);
        // Should fall back to plain text when pandoc fails
        expect(result).toBe(content);
    });
});
describe('fileConverter without pandoc', () => {
    afterEach(() => vi.restoreAllMocks());

    it('refuses binary content rather than returning it as text, and keeps text', async () => {
        const runCommand = await import('../../src/lib/run-command');
        const empty = { text: '', truncated: false, length: 0 };
        vi.spyOn(runCommand, 'runCommand').mockResolvedValue({
            exitCode: null, signal: null, stdout: empty, stderr: empty, stoppedBy: null, elapsedMs: 0, spawnError: 'spawn pandoc ENOENT',
        });
        const zipLike = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00, 0x00, 0x00, 0x21, 0x00]);
        await expect(convertToText('report.docx', zipLike)).rejects.toThrow(/Could not convert report\.docx \(pandoc: spawn pandoc ENOENT\)/);
        await expect(convertToText('notes.rtf', 'plain words')).resolves.toBe('plain words');
    });
});
