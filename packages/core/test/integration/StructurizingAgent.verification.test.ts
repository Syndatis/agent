import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

import StructurizingAgent from "../../src/agents/StructurizingAgent";
import { ConsoleInstrumentation } from "../../src/lib/ConsoleInstrumentation";
import {
  getTestTimeout,
  requireTestExecutor,
  shouldRunIntegrationTests,
} from "../helpers/testConnectionHelper";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const testPDFPath = path.join(__dirname, "..", "docs", "test.pdf");

const SCHEMA = {
  name: "simpleSchema",
  schema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Title of the document" },
      summary: { type: "string", description: "Short summary of the document content" },
    },
    required: ["title", "summary"],
  },
};

describe.runIf(shouldRunIntegrationTests())(
  "StructurizingAgent verification (TEST_CONNECTION_ID)",
  () => {
    test(
      "extracts title + summary from a PDF",
      async () => {
        const executor = await requireTestExecutor();
        if (!fs.existsSync(testPDFPath)) {
          throw new Error(`Test PDF not present at ${testPDFPath}`);
        }

        const agent = new StructurizingAgent(executor, SCHEMA);
        agent.setInstrumentation(new ConsoleInstrumentation());

        const base64 = fs.readFileSync(testPDFPath).toString("base64");
        const result = await agent.execute({ filename: "test.pdf", file: base64 });
        const json = JSON.parse(result.content);
        expect(json).toMatchObject({
          title: expect.any(String),
          summary: expect.any(String),
        });
      },
      getTestTimeout(),
    );

    test(
      "extracts title + summary from a URL",
      async () => {
        const executor = await requireTestExecutor();

        const agent = new StructurizingAgent(executor, SCHEMA);
        agent.setInstrumentation(new ConsoleInstrumentation());

        const result = await agent.execute({
          url: "https://en.wikipedia.org/wiki/Miss%5FMeyers",
          toMarkdown: true,
        });
        const json = JSON.parse(result.content);
        expect(json).toMatchObject({
          title: expect.any(String),
          summary: expect.any(String),
        });
      },
      getTestTimeout(),
    );

    test("rejects invalid input", async () => {
      const executor = await requireTestExecutor();

      const agent = new StructurizingAgent(executor, SCHEMA);
      await expect(agent.execute({})).rejects.toThrow();
    });
  },
);
