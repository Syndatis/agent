import StateMachineAgent from '../agents/StateMachineAgent.js';
import { Tool } from '../classes/LLMExecutor.js';

export const createStateTransitionTool = (agent: StateMachineAgent): Tool => ({
    name: 'stateTransitionTool',
    description: 'Tool to trigger state transitions',
    parameters: [{ name: 'result', type: 'string', required: true }],
    executor: async (params: Record<string, unknown>) => {
        const result = params.result as string;
        const success = result.toLowerCase().includes('success');
        
        // Set the values for parameter mapping
        agent.getStateParameters().set('done', success);
        agent.getStateParameters().set('toolResult', result); // Use a different name to avoid conflict
        
        // Set nextState to 'end' if successful
        // All current tests that use this tool transition to 'end'
        if (success) {
            agent.getStateParameters().set('nextState', 'end');
        }
        
        return JSON.stringify({ done: success, result: result });
    },
});