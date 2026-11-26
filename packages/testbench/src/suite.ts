import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

import { OpenAILLMExecutor } from "@syndatis-agent/core/classes";
import type { Response, Tool } from "@syndatis-agent/core/classes/LLMExecutor";

export interface SuiteCase {
    prompt: string;
    /** Printed under the question, e.g. what the answer should be. */
    note?: string;
}

export interface Verdict {
    correct: boolean;
    message: string;
}

/** The non-empty lines of a file in the package's data directory. */
export const readDataLines = (file: string): string[] => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(here, "..", "data", file), "utf-8").split("\n").filter(line => line.trim() !== "");
};

/** The OpenAI-compatible endpoint the live suites ask: a local LM Studio. */
export const LIVE_MODEL_URL = "http://127.0.0.1:1234/v1";

/**
 * Ask each case of a suite and report how many the model got right.
 *
 * Runs against {@link LIVE_MODEL_URL}; the first command-line argument that
 * is not a `--flag` names the model.
 */
export const runSuite = async <C extends SuiteCase>(cases: C[], tools: Tool[], judge: (testCase: C, response: Response) => Verdict) => {
    const executor = new OpenAILLMExecutor(LIVE_MODEL_URL, 'lm-studio');
    const model = process.argv.slice(2).find(arg => !arg.startsWith("--"));
    if (model) {
        executor.setParams({ model });
    }
    for (const tool of tools) {
        executor.addTool(tool);
    }

    let correct = 0;
    let incorrect = 0;
    const startTime = Date.now();

    for (const [index, testCase] of cases.entries()) {
        console.log(`Question ${index + 1} / ${cases.length}: ${testCase.prompt}`);
        if (testCase.note) {
            console.log(testCase.note);
        }
        const response = await executor.executeStreaming(testCase.prompt, () => {});
        const verdict = judge(testCase, response);
        console.log(`${verdict.correct ? "✅ Correct" : "❌ Incorrect"}: ${verdict.message}`);
        if (verdict.correct) {
            correct++;
        } else {
            incorrect++;
        }
    }

    const totalTime = (Date.now() - startTime) / 1000;
    const averageTime = totalTime / cases.length;
    const correctPercentage = (correct / cases.length) * 100;

    console.log("\n--- Report ---");
    console.log(`Correct responses: ${correct}`);
    console.log(`Incorrect responses: ${incorrect}`);
    console.log(`Total questions: ${cases.length}`);
    console.log(`Correctness: ${correctPercentage.toFixed(2)}%`);
    console.log(`Total processing time: ${totalTime.toFixed(2)}s`);
    console.log(`Average time per question: ${averageTime.toFixed(2)}s`);
    console.log("--------------");
};

/** A tool the suites offer the model; calling it is what they measure, so it does nothing. */
export const stubTool = (name: string, description: string, parameters: Tool["parameters"]): Tool => ({
    name,
    description,
    parameters,
    executor: () => Promise.resolve("Not implemented"),
});

/** Run `main` when `moduleUrl` is the script node was started with. */
export const runIfMain = (moduleUrl: string, main: () => Promise<void>) => {
    if (process.argv[1] && moduleUrl === pathToFileURL(process.argv[1]).href) {
        main().catch((error) => {
            console.error(error);
            process.exitCode = 1;
        });
    }
};
