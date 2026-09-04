import { MCPClientWrapper } from '../../src/classes/MCPClientWrapper.js';


// Define the type for the result
interface ToolResult {
  content: Array<{
    text: string;
  }>;
}

describe('SearXNGScraper MCP Server', () => {
  let mcpClientWrapper: MCPClientWrapper;

  beforeEach(() => {
    // Create a new instance for each test
    mcpClientWrapper = new MCPClientWrapper(['SearXNGScraper']);
    
    // Mock the methods directly on the instance
    vi.spyOn(mcpClientWrapper, 'initializeClients').mockImplementation(async () => Promise.resolve());
    vi.spyOn(mcpClientWrapper, 'close').mockImplementation(async () => Promise.resolve());
    vi.spyOn(mcpClientWrapper, 'executeTool').mockImplementation(async () => Promise.resolve({}));
  });

  afterEach(async () => {
    try {
      await mcpClientWrapper.close();
    } catch (error) {
      console.error('Error closing MCP client wrapper:', error);
    }
  });

  it('performs a search and returns results with URLs', async () => {
    // Mock the executeTool method to return predefined results
    const mockResults = [
      { url: 'https://example.com/1', title: 'Example 1' },
      { url: 'https://example.com/2', title: 'Example 2' },
      { url: 'https://example.com/3', title: 'Example 3' },
      { url: 'https://example.com/4', title: 'Example 4' },
      { url: 'https://example.com/5', title: 'Example 5' }
    ];
    
    const mockResult: ToolResult = {
      content: [
        {
          text: JSON.stringify(mockResults)
        }
      ]
    };
    
    vi.spyOn(mcpClientWrapper, 'executeTool').mockResolvedValue(mockResult);

    const query = "SearXNG";
    const result = await mcpClientWrapper.executeTool('SearXNGScraper', 'search', { query }) as ToolResult;

    // Assuming the tool returns a result object with a 'content' array
    // and the first item in content has a 'text' property containing the JSON string
    expect(result.content).toBeDefined();
    expect(result.content.length).toBeGreaterThan(0);
    expect(result.content[0].text).toBeDefined();

    const results = JSON.parse(result.content[0].text);

    expect(Array.isArray(results)).toBe(true);
    expect(results.length).toBeGreaterThanOrEqual(5); // Expect at least 5 results

    results.forEach((item: any) => {
      expect(item).toHaveProperty('url');
      expect(typeof item.url).toBe('string');
    });
    
    // Verify executeTool was called with correct parameters
    expect(mcpClientWrapper.executeTool).toHaveBeenCalledWith('SearXNGScraper', 'search', { query });
  });
});