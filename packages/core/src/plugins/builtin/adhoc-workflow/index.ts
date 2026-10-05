import { ADHOC_WORKFLOW_TOOL_NAME, createAdhocWorkflowTool } from '../../../agents/adhoc-workflow-tool.js';
import type { NativePlugin } from '../../types.js';

/** Ability a workflow state declares to get the ad-hoc workflow tool. */
export const ADHOC_WORKFLOW_ABILITY = 'skill:adhoc-workflow';

/**
 * Exposes the ad-hoc workflow tool to workflow STATES (ability-resolved
 * through the global AbilityRegistry) and to sessions that explicitly
 * load the plugin. The tool is built WITHOUT a caller context here, so it
 * runs the definition on a fresh executor from the default connection —
 * chat sessions and persona subagents get the context-bound copy from
 * `SessionManager.attachToolSources` / `attachPersonaTools` instead, which
 * runs on the caller's own executor.
 */
export function createAdhocWorkflowPlugin(): NativePlugin {
  return {
    name: 'adhoc-workflow',
    version: '0.1.0',
    description:
      'Define a workflow inline (StateGraphConfig), have it validated (shape, graph termination, and a ' +
      'semantic pass by the ad-hoc-workflow-runner persona), and run it. Tools: ' +
      `${ADHOC_WORKFLOW_TOOL_NAME}.`,
    abilities: {
      [ADHOC_WORKFLOW_ABILITY]: [ADHOC_WORKFLOW_TOOL_NAME],
    },
    tools: [createAdhocWorkflowTool()],
  };
}
