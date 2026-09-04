import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from 'url';

import { OpenAILLMExecutor } from "@syndatis-agent/core/classes";
import type { Tool } from "@syndatis-agent/core/classes/LLMExecutor";

export const main = async () => {
    // Testbench runs against a local LMStudio by default; override via argv.
    const executor = new OpenAILLMExecutor('http://127.0.0.1:1234/v1', 'lm-studio');

    if (process.argv.length > 2) {
        executor.setParams({ model: process.argv[2] });
    }

    const fileReadTool: Tool = {
        name: "file_read",
        description: "Read the raw contents of a file",
        parameters: [
            { name: "file_name", type: "string", required: true }
        ],
        executor: () => Promise.resolve("Not implemented")
    };

    const databaseQueryTool: Tool = {
        name: "database_query",
        description: "Query a database with a given query string",
        parameters: [
            { name: "query", type: "string", required: true }
        ],
        executor: () => Promise.resolve("Not implemented")
    };

    executor.addTool(fileReadTool);
    executor.addTool(databaseQueryTool);

    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    const queriesPath = path.join(__dirname, "..", "data", "queries.txt");
    const queries = fs.readFileSync(queriesPath, "utf-8").split("\n").filter(line => line.trim() !== "");

    let correct = 0;
    let incorrect = 0;
    const startTime = Date.now();

    let counter = 1;
    let num = queries.length;
    for (const queryLine of queries) {
        const [expectedTool, query] = queryLine.split("|");
        console.log(`Question ${counter} / ${num}: ${query}`);
        console.log(`Expected tool: ${expectedTool}`);

        const response = await executor.executeStreaming(query, () => {});

        if (response.tool_calls && response.tool_calls.length > 0) {
            const calledTool = response.tool_calls[0].name;
            if (calledTool === expectedTool) {
                console.log(`✅ Correct: LLM called the correct tool: ${calledTool}`);
                correct++;
            } else {
                console.log(`❌ Incorrect: LLM called the wrong tool: ${calledTool}`);
                incorrect++;
            }
        } else {
            console.log(`❌ Incorrect: LLM did not call a tool. LLM response: ${response.content}`);
            incorrect++;
        }
        counter++;
    }

    const endTime = Date.now();
    const totalTime = (endTime - startTime) / 1000;
    const averageTime = totalTime / queries.length;
    const correctPercentage = (correct / queries.length) * 100;

    console.log("\n--- Report ---");
    console.log(`Correct responses: ${correct}`);
    console.log(`Incorrect responses: ${incorrect}`);
    console.log(`Total questions: ${queries.length}`);
    console.log(`Correctness: ${correctPercentage.toFixed(2)}%`);
    console.log(`Total processing time: ${totalTime.toFixed(2)}s`);
    console.log(`Average time per question: ${averageTime.toFixed(2)}s`);
    console.log("--------------");
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}
