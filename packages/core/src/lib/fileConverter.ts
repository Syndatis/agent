import { exec } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';

// Import and configure pdfjs-dist
import pdf2md from '@opendocsg/pdf2md';

const execAsync = util.promisify(exec);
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
    try {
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
        
        // For other formats, use temp files and pandoc
        const safeFileName = sanitizeFilename(fileName);
        let tempInputPath: string | undefined;
        let tempOutputPath: string | undefined;
        
        try {
            tempInputPath = path.join(os.tmpdir(), safeFileName);
            await fs.writeFile(tempInputPath, fileBuffer);
            
            // Create temp output file
            tempOutputPath = path.join(os.tmpdir(), `${path.basename(safeFileName, path.extname(safeFileName))}.${markdown ? 'md' : 'txt'}`);
            
            // Convert using pandoc for other formats
            const command = `pandoc -t ${markdown ? 'gfm-raw_html' : 'plain'} "${tempInputPath}" -o "${tempOutputPath}"`;
            const { stderr } = await execAsync(command);
            
            if (stderr) {
                throw new Error(`Pandoc conversion failed: ${stderr}`);
            }
            
            const content = await fs.readFile(tempOutputPath, 'utf-8');
            return content;
        } catch (error: unknown) {
            // If pandoc fails, try reading as plain text
            if (fileBuffer.length > 0 && fileBuffer.toString('utf-8').trim() !== '') {
                return fileBuffer.toString('utf-8');
            }
            throw error;
        } finally {
            // Clean up temp files
            try {
                if (tempInputPath) {
                    await fs.unlink(tempInputPath);
                }
            } catch {
                // Ignore cleanup errors to avoid masking the original error
            }
            try {
                if (tempOutputPath) {
                    await fs.unlink(tempOutputPath);
                }
            } catch {
                // Ignore cleanup errors to avoid masking the original error
            }
        }
    } catch (error: unknown) {
        throw error;
    }
}
