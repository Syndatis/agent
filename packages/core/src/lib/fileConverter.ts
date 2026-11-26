import fs from 'node:fs/promises';
import path from 'node:path';

// Import and configure pdfjs-dist
import pdf2md from '@opendocsg/pdf2md';

import { runCommand } from './run-command.js';
import { withTempDir } from './temp-dir.js';

// pdf2md is CommonJS at runtime but ships an ESM-style default declaration.
// Node's default import is the callable module.exports value; NodeNext's type
// interpretation sees the CJS namespace, so normalize that packaging mismatch
// once at the boundary.
const convertPdfToMarkdown = pdf2md as unknown as (input: Buffer) => Promise<string>;

// Sanitize file names to remove special characters
function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

export async function convertToMarkdown(fileName: string, content: string | Buffer, markdown?: boolean): Promise<string> {
    // Convert string content to Buffer
    const fileBuffer = typeof content === 'string' ? Buffer.from(content) : content;
    // Check for empty file
    if (fileBuffer.length === 0) {
        throw new Error('File is empty (0 bytes)');
    }
    
    const fileExt = fileName.split('.').pop()?.toLowerCase() || '';
    
    // For text-based files, convert buffer to string
    const textExtensions = ['txt', 'md', 'markdown', 'js', 'jsx', 'ts', 'tsx', 'html', 'css', 'scss', 'json', 'yaml', 'yml', 'xml', 'csv'];
    if (textExtensions.includes(fileExt) && !markdown) {
        return fileBuffer.toString('utf-8');
    }
    
    // Handle PDF files separately with pdf2md using buffer directly
    if (fileExt === 'pdf') {
        return await convertPdfToMarkdown(fileBuffer);
    }
    
    // Other formats go through pandoc, in a directory of this call's own.
    const safeFileName = sanitizeFilename(fileName);
    return await withTempDir('convert', async (dir) => {
        const tempInputPath = path.join(dir, safeFileName);
        const tempOutputPath = path.join(dir, `${path.basename(safeFileName, path.extname(safeFileName))}.out.${markdown ? 'md' : 'txt'}`);
        await fs.writeFile(tempInputPath, fileBuffer);
        const result = await runCommand({
            command: 'pandoc',
            args: ['-t', markdown ? 'gfm-raw_html' : 'plain', tempInputPath, '-o', tempOutputPath],
            timeoutMs: 120_000,
        });
        // A warning on stderr is not a failure; the exit code says.
        if (result.exitCode === 0) return await fs.readFile(tempOutputPath, 'utf-8');
        const why = result.spawnError ?? (result.stderr.text.trim() || `exit code ${result.exitCode ?? result.signal}`);
        // Without pandoc, text that is valid UTF-8 can still be read as it is; binary data cannot.
        if (looksLikeText(fileBuffer)) return fileBuffer.toString('utf-8');
        throw new Error(`Could not convert ${fileName} (pandoc: ${why})`);
    });
}

/** UTF-8 text without control characters other than whitespace. */
function looksLikeText(buffer: Buffer): boolean {
    const text = buffer.toString('utf-8');
    if (!text.trim() || text.includes('\uFFFD')) return false;
    return !/[\u0000-\u0008\u000E-\u001F]/.test(text);
}
