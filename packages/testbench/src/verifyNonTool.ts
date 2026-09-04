import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

import { OpenAILLMExecutor } from "@syndatis-agent/core/classes";
import type { Tool } from "@syndatis-agent/core/classes/LLMExecutor";

export const main = async () => {
    // Testbench runs against a local LMStudio by default; override via argv.
    const executor = new OpenAILLMExecutor('http://127.0.0.1:1234/v1', 'lm-studio');

    if (process.argv.length > 2) {
        executor.setParams({ model: process.argv[2] });
    }

    const calculateTool: Tool = {
        name: "calculate",
        description: "Takes two numbers and an operation from \"+\", \"-\", \"/\", \"*\" and computes the result of that operation on those numbers",
        parameters: [
            { name: "num1", type: "number", required: true },
            { name: "operation", type: "string", required: true },
            { name: "num2", type: "number", required: true }
        ],
        executor: () => Promise.resolve("Not implemented")
    };

    const readFileTool: Tool = {
        name: "read_file",
        description: "Read the raw contents of file_name",
        parameters: [
            { name: "file_name", type: "string", required: true }
        ],
        executor: () => Promise.resolve("Not implemented")
    };

    executor.addTool(calculateTool);
    executor.addTool(readFileTool);

    const here = path.dirname(fileURLToPath(import.meta.url));
    const triviasPath = path.join(here, "..", "data", "trivias.txt");
    const trivias = fs.readFileSync(triviasPath, "utf-8").split("\n").filter(line => line.trim() !== "");

    let correct = 0;
    let incorrect = 0;
    const startTime = Date.now();

    let counter = 1;
    let num = trivias.length;
    for (const trivia of trivias) {
        console.log(`Question ${counter} / ${num}: ${trivia}`);
        const response = await executor.executeStreaming(trivia, () => {});
        if (response.tool_calls && response.tool_calls.length > 0) {
            console.log("❌ Incorrect: LLM called a tool: " + JSON.stringify(response.tool_calls[0]));
            if (response.thinking) {
                console.log("LLM thought: " + response.thinking);
            }
            incorrect++;
        } else {
            console.log("✅ Correct: LLM answered directly.");
            correct++;
        }
        counter++;
    }

    const endTime = Date.now();
    const totalTime = (endTime - startTime) / 1000;
    const averageTime = totalTime / trivias.length;
    const correctPercentage = (correct / trivias.length) * 100;

    console.log("\n--- Report ---");
    console.log(`Correct responses: ${correct}`);
    console.log(`Incorrect responses: ${incorrect}`);
    console.log(`Total questions: ${trivias.length}`);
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
