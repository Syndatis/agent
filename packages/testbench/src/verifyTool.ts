import { readDataLines, runIfMain, runSuite, stubTool } from "./suite.js";

/** Requests that need a tool: the model should call the one each line of queries.txt names. */
export const main = async () => {
    const tools = [
        stubTool("file_read", "Read the raw contents of a file", [
            { name: "file_name", type: "string", required: true }
        ]),
        stubTool("database_query", "Query a database with a given query string", [
            { name: "query", type: "string", required: true }
        ]),
    ];
    const cases = readDataLines("queries.txt").map(line => {
        const [expectedTool, prompt] = line.split("|");
        return { prompt, expectedTool, note: `Expected tool: ${expectedTool}` };
    });

    await runSuite(cases, tools, (testCase, response) => {
        if (!response.tool_calls || response.tool_calls.length === 0) {
            return { correct: false, message: `LLM did not call a tool. LLM response: ${response.content}` };
        }
        const calledTool = response.tool_calls[0].name;
        return calledTool === testCase.expectedTool
            ? { correct: true, message: `LLM called the correct tool: ${calledTool}` }
            : { correct: false, message: `LLM called the wrong tool: ${calledTool}` };
    });
};

runIfMain(import.meta.url, main);
