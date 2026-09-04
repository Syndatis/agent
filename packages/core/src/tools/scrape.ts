import { exec } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

import type { LLMExecutor, Tool } from "../classes/LLMExecutor.js";
import { ConnectionService } from '../services/ConnectionService.js';

const execAsync = promisify(exec);

function decodeHtmlEntities(text: string): string {
    return text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_match, value: string) => String.fromCodePoint(Number(value)))
        .replace(/&#x([0-9a-f]+);/gi, (_match, value: string) => String.fromCodePoint(parseInt(value, 16)));
}

/** Dependency-free, bounded HTML-to-readable-markdown fallback. */
function htmlToMarkdown(html: string): string {
    const withoutActiveContent = html
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
    const structured = withoutActiveContent
        .replace(/<h1\b[^>]*>/gi, '\n# ')
        .replace(/<h2\b[^>]*>/gi, '\n## ')
        .replace(/<h3\b[^>]*>/gi, '\n### ')
        .replace(/<li\b[^>]*>/gi, '\n- ')
        .replace(/<br\s*\/?\s*>/gi, '\n')
        .replace(/<\/(?:h[1-6]|p|div|li|tr|section|article)>/gi, '\n')
        .replace(/<[^>]*>/g, '');
    return decodeHtmlEntities(structured)
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Summarise a Wikipedia page, focused on `topic`.
 *
 * The summarising model is the caller's configured connection — either
 * one passed in explicitly, or the one named by DEFAULT_CONNECTION_ID.
 * This deliberately does NOT pin a provider: doing so previously meant
 * an uncredentialed OpenRouter client that failed every call with an
 * opaque 401 for anyone without an OPENROUTER_API_KEY.
 */
export async function getWikiSummary(args: { pageid: string, topic: string }, summarizer?: LLMExecutor) : Promise<string> {
    const uri = `https://en.wikipedia.org/?curid=${args.pageid}&action=raw`;
    const text = await fetch(uri).then(res => res.text());
    const prompt = `### INSTRUCTION ###

Below you will be given the markdown for an entire Wikipedia page. Write a short summary of the page contents, starting with anything that is relevant to the topic <topic>${args.topic}</topic>, if present. Do not write about anything not present in the page!

### DATA ###
${text}`;
    const llm = summarizer ?? await ConnectionService.createDefaultExecutor();
    llm.setSystemPrompt("You are an article summarizer, your job is to summarize the given article in maximum 5 paragraphs, with focus on a specific topic. You do not use any world knowledge to fill in information not in the article.");
    const summary = await llm.execute(prompt);
    return summary.content ?? "No summary found.";
}

export const getWikiSummaryTool: Tool = {
    name: "getWikiSummary",
    description: "Gets the summary of a Wikipedia page given a page ID and a topic.",
    parameters: [{
        type: "string",
        name: "pageid",
        description: "The page ID of the Wikipedia page to get.",
        required: true
    }, {
        type: "string",
        name: "topic",
        description: "The topic to focus on in the summary.",
        required: true,
        longForm: true
    }],
    executor: (params: Record<string, unknown>) => getWikiSummary({ pageid: params.pageid as string, topic: params.topic as string })
};

export async function getWikiPage(args: { pageid: string }) : Promise<string> {
    const uri = `https://en.wikipedia.org/?curid=${args.pageid}&action=raw`;
    const text = await fetch(uri).then(res => res.text());
    return text;
}

export const getWikiPageTool: Tool = {
    name: "getWikiPage",
    description: "Gets the raw text of a Wikipedia page given a page ID.",
    parameters: [{
        type: "string",
        name: "pageid",
        description: "The page ID of the Wikipedia page to get.",
        required: true
    }],
    executor: (params: Record<string, unknown>) => getWikiPage({ pageid: params.pageid as string })
};

export async function scrape(args: { uri: string }) : Promise<string> {
    try {
        const response = await fetch(args.uri);
        if (args.uri.toLowerCase().endsWith('.docx')) {
            // Handle DOCX files with pandoc
            const arrayBuffer = await response.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            
            const tempDir = os.tmpdir();
            const randomSuffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
            const inputFileName = `temp-${randomSuffix}.docx`;
            const outputFileName = `temp-${randomSuffix}.md`;
            const tempInputPath = path.join(tempDir, inputFileName);
            const tempOutputPath = path.join(tempDir, outputFileName);

            try {
                await fs.promises.writeFile(tempInputPath, buffer);
                await execAsync(`pandoc -s "${tempInputPath}" -t markdown -o "${tempOutputPath}"`);
                const markdownContent = await fs.promises.readFile(tempOutputPath, 'utf8');
                return markdownContent;
            } catch (error) {
                console.error(`Pandoc conversion error for ${args.uri}: ${error}`);
                return "";
            } finally {
                // Attempt to delete the temporary files
                try {
                    await fs.promises.unlink(tempInputPath);
                } catch (e) {
                    console.error(`Error deleting temporary input file: ${e}`);
                }
                try {
                    await fs.promises.unlink(tempOutputPath);
                } catch (e) {
                    console.error(`Error deleting temporary output file: ${e}`);
                }
            }
        } else {
            const text = await response.text();
            if (text.toLocaleLowerCase().includes("<html")) {
                return htmlToMarkdown(text);
            } else {
                return text; // assume plain text format
            }
        }
    } catch (error) {
        console.error("Error fetching contents from URI: " + args.uri, error);
        return "";
    }
}

export const scrapeTool: Tool = {
    name: "scrape",
    description: "Scrapes the contents of a website given by the URI and converts its contents to markdown.",
    parameters: [{
        type: "string",
        name: "uri",
        description: "The URI to scrape.",
        required: true         
    }],
    executor: (params: Record<string, unknown>) => scrape({ uri: params.uri as string })
};

export type WikiSearchResult = {
    title: string;
    url: string;
}

export async function searchWiki(args: { query: string }): Promise<WikiSearchResult[]> {
    const uri = `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=5&srprop=&srsearch=${args.query}`;
    const response = await fetch(uri);
    if (!response.ok) {
        throw new Error(`Error fetching from Wikipedia: ${response.statusText}`);
    }
    const json = await response.json();
    const retVal: WikiSearchResult[] = [];

    for (const res of json.query?.search ?? []) {
        retVal.push({
            title: res.title,
            url: `https://en.wikipedia.org/?curid=${res.pageid}&action=raw`
        });
    }    
    return retVal;
}

export const searchWikiTool: Tool = {
    name: "searchWiki",
    description: "Searches Wikipedia for a query and returns an array of 5 top results as {title, url} objects.",
    parameters: [{
        type: "string",
        name: "query",
        description: "The query to search for.",
        required: true
    }],
    executor: async (params: Record<string, unknown>) => {
        const retArray = await searchWiki({ query: params.query as string });
        return JSON.stringify(retArray);
    }
}
