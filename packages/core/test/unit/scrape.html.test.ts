import { scrape } from '../../src/tools/scrape';


// Mock fetch globally for all tests in this file
(global.fetch as any) = vi.fn();

describe('scrape HTML string conversion tests', () => {
    beforeEach(() => {
        // Reset the mock before each test
        (global.fetch as any).mockReset();
    });

    it('should convert HTML string to markdown', async () => {
        // Mock HTML response
        const mockHtmlResponse = {
            ok: true,
            text: vi.fn<() => Promise<string>>()
                .mockResolvedValue('<html><body><h1>Hello World</h1><p>This is a test.</p></body></html>')
        };
        
        // Set up the mock to return HTML response
        (global.fetch as any).mockResolvedValue(mockHtmlResponse);

        // Test scraping an HTML page
        const scrapedContent = await scrape({ uri: "https://example.com/test.html" });
        expect(scrapedContent).toBeDefined();
        
        // The content should be converted to markdown
        // The exact output might vary depending on the MarkItDown implementation,
        // but it should contain the text content from the HTML
        expect(scrapedContent).toContain("Hello World");
        expect(scrapedContent).toContain("This is a test");
        
        // Verify fetch was called with correct URL
        expect((global.fetch as any)).toHaveBeenCalledWith("https://example.com/test.html");
    });

    it('should handle plain text content', async () => {
        // Mock plain text response
        const mockTextResponse = {
            ok: true,
            text: vi.fn<() => Promise<string>>()
                .mockResolvedValue('This is plain text content.')
        };
        
        // Set up the mock to return plain text response
        (global.fetch as any).mockResolvedValue(mockTextResponse);

        // Test scraping plain text content
        const scrapedContent = await scrape({ uri: "https://example.com/plain.txt" });
        expect(scrapedContent).toBeDefined();
        expect(scrapedContent).toBe('This is plain text content.');
        
        // Verify fetch was called with correct URL
        expect((global.fetch as any)).toHaveBeenCalledWith("https://example.com/plain.txt");
    });
});