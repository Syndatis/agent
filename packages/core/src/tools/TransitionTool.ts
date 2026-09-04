import { Tool } from '../classes/LLMExecutor.js';

export const createTransitionTool = (agent: any): Tool => ({
    name: "transition",
    description: "Transitions to a new state.",
    parameters: [
        {
            name: "state",
            type: "string",
            description: "The name of the state to transition to.",
            required: true,
        },
    ],
    executor: async (params: Record<string, unknown>) => {
        const state = params.state as string;
        agent.getStateParameters().set('nextState', state);
        return `Transitioning to ${state}...`;
    },
});