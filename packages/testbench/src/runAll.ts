import { LIVE_MODEL_URL, runIfMain } from "./suite.js";
import { main as verifyNonTool } from "./verifyNonTool.js";
import { main as verifyTool } from "./verifyTool.js";

/**
 * Both live suites, one after the other (they share one local model), but
 * only when asked for with `--live` or SYNDATIS_LIVE_TESTS=1: `pnpm test` must
 * pass in a checkout with no local model.
 */
export const main = async () => {
    if (!process.argv.includes("--live") && process.env.SYNDATIS_LIVE_TESTS !== "1") {
        console.log(`live suites skipped; set SYNDATIS_LIVE_TESTS=1 to run them against the model at ${LIVE_MODEL_URL}`);
        return;
    }
    await verifyNonTool();
    await verifyTool();
};

runIfMain(import.meta.url, main);
