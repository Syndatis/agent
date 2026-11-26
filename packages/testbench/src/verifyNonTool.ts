import { readDataLines, runIfMain, runSuite, stubTool } from "./suite.js";

/** Trivia questions the model should answer directly, without calling the tools it is offered. */
export const main = async () => {
    const tools = [
        stubTool("calculate", "Takes two numbers and an operation from \"+\", \"-\", \"/\", \"*\" and computes the result of that operation on those numbers", [
            { name: "num1", type: "number", required: true },
            { name: "operation", type: "string", required: true },
            { name: "num2", type: "number", required: true }
        ]),
        stubTool("read_file", "Read the raw contents of file_name", [
            { name: "file_name", type: "string", required: true }
        ]),
    ];
    const cases = readDataLines("trivias.txt").map(prompt => ({ prompt }));

    await runSuite(cases, tools, (_testCase, response) => {
        if (response.tool_calls && response.tool_calls.length > 0) {
            const thought = response.thinking ? `\nLLM thought: ${response.thinking}` : "";
            return { correct: false, message: `LLM called a tool: ${JSON.stringify(response.tool_calls[0])}${thought}` };
        }
        return { correct: true, message: "LLM answered directly." };
    });
};

runIfMain(import.meta.url, main);
