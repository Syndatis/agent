import { FastMCP } from "fastmcp";
import { z } from "zod";

import { getWikiPage, getWikiSummary, scrape, searchWiki } from "../../src/tools/scrape.js";

const server = new FastMCP({
  name: "WikipediaScraper",
  version: "1.0.0"
});

// Define tools
server.addTool({
  name: "getWikiSummary",
  description: "Gets the summary of a Wikipedia page given a page ID and a topic.",
  parameters: z.object({
    pageid: z.string().describe("The page ID of the Wikipedia page to get."),
    topic: z.string().describe("The topic to focus on in the summary.")
  }),
  execute: async (args) => {
    const result = await getWikiSummary(args);
    return {
      content: [{ type: "text", text: result }]
    };
  }
});

server.addTool({
  name: "getWikiPage",
  description: "Gets the raw text of a Wikipedia page given a page ID.",
  parameters: z.object({
    pageid: z.string().describe("The page ID of the Wikipedia page to get.")
  }),
  execute: async (args) => {
    const result = await getWikiPage(args);
    return {
      content: [{ type: "text", text: result }]
    };
  }
});

server.addTool({
  name: "scrape",
  description: "Scrapes the contents of a URI and converts it to markdown.",
  parameters: z.object({
    uri: z.string().describe("The URI to scrape.")
  }),
  execute: async (args) => {
    const result = await scrape(args);
    return {
      content: [{ type: "text", text: result }]
    };
  }
});

server.addTool({
  name: "searchWiki",
  description: "Searches Wikipedia for a query and returns an array of 5 top results as {title, url} objects.",
  parameters: z.object({
    query: z.string().describe("The query to search for.")
  }),
  execute: async (args) => {
    const retArray = await searchWiki(args);
    return {
      content: [{ type: "text", text: JSON.stringify(retArray) }]
    };
  }
});

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') {
    console.error('Client disconnected, ending process.');
    process.exit(1);
  } else {
    throw err;
  }
});

server.start({
  transportType: "stdio",
});

server.on("connect", async (event) => {
  console.error("Client connected:", event.session);
});

server.on("disconnect", async (event) => {
  console.error("Client disconnected:", event.session);
});

process.on('SIGINT', async () => {
  console.error("Received SIGINT. Closing server...");
  process.exit(0);
});