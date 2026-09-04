import { scrape, searchWiki } from '../../src/tools/scrape';


// Mock fetch globally for all tests in this file
(global.fetch as any) = vi.fn();

describe('scrape tests', () => {
    beforeEach(() => {
        // Reset the mock before each test
        (global.fetch as any).mockReset();
    });

    it('should search Wikipedia and scrape the first result', async () => {
        // Mock Wikipedia search API response
        const mockSearchResponse = {
            ok: true,
            json: vi.fn<() => Promise<{ query: { search: { title: string; pageid: number }[] } }>>()
                .mockResolvedValue({
                    query: {
                        search: [
                            { title: "TypeScript", pageid: 12345 }
                        ]
                    }
                })
        };
        
        // Mock Wikipedia page content response
        const mockPageResponse = {
            ok: true,
            text: vi.fn<() => Promise<string>>()
                .mockResolvedValue("# TypeScript\nTypeScript is a programming language...")
        };
        
        // Set up the mock to return different responses based on the URL
        (global.fetch as any)
            .mockResolvedValueOnce(mockSearchResponse) // First call for search
            .mockResolvedValueOnce(mockPageResponse);   // Second call for scraping

        const wikiSearchResults = await searchWiki({ query: "TypeScript" });
        expect(wikiSearchResults).toBeDefined();
        expect(wikiSearchResults.length).toBeGreaterThan(0);

        if (wikiSearchResults.length > 0) {
            const scrapedContent = await scrape({ uri: wikiSearchResults[0].url });
            expect(scrapedContent).toBeDefined();
            // Verify fetch was called with correct URLs
            expect((global.fetch as any)).toHaveBeenCalledWith(
                expect.stringContaining('wikipedia.org/w/api.php')
            );
            expect((global.fetch as any)).toHaveBeenCalledWith(
                expect.stringContaining('wikipedia.org/?curid=')
            );
        }
    })
});

describe('searchWiki tests', () => {
    beforeEach(() => {
        // Reset the mock before each test
        (global.fetch as any).mockReset();
    });

    it('should search Academy Awards Wikipedia page', async () => {
        // Mock Wikipedia search API response
        const mockSearchResponse = {
            ok: true,
            json: vi.fn<() => Promise<{ query: { search: { title: string; pageid: number }[] } }>>()
                .mockResolvedValue({
                    query: {
                        search: [
                            { title: "Academy Awards", pageid: 67890 }
                        ]
                    }
                })
        };
        
        (global.fetch as any).mockResolvedValue(mockSearchResponse);

        const results = await searchWiki({ query: "Academy Award for Best Actress 2025 winner" });
        expect(results).toBeDefined();
        expect(results.length).toBeGreaterThan(0);
        // Verify fetch was called with correct URL
        expect((global.fetch as any)).toHaveBeenCalledWith(
            expect.stringContaining('wikipedia.org/w/api.php')
        );
    });
});
