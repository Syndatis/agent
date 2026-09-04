import StateMachineAgent, { AgentState } from '../../src/agents/StateMachineAgent';
import { LLMExecutor, Tool } from '../../src/classes/LLMExecutor';
import { ConsoleInstrumentation } from '../../src/lib/ConsoleInstrumentation';
import {
  getTestTimeout,
  requireTestExecutor,
  shouldRunIntegrationTests,
} from '../helpers/testConnectionHelper';

// Maze symbols
const WALL = '#';
const EMPTY = ' ';
const ROBOT = '@';
const ROBOT_ON_TREASURE = '&';

// Define maze cell types
type Cell = typeof WALL | typeof EMPTY | typeof ROBOT | '$' | typeof ROBOT_ON_TREASURE;
type Position = [number, number]; // [row, col]

// Generate a static, solvable maze
function generateMaze(_size: number = 7): { grid: Cell[][], start: Position, treasure: Position } {
    const grid: Cell[][] = [
        ['#','#','#','#','#','#','#'],
        ['#','@',' ','#',' ',' ','#'],
        ['#',' ',' ','#',' ',' ','#'],
        ['#',' ',' ',' ',' ',' ','#'],
        ['#',' ','#','#','#',' ','#'],
        ['#','#','#','#',' ','$','#'],
        ['#','#','#','#','#','#','#']
    ];
    const start: Position = [1, 1];
    const treasure: Position = [5, 5];
    return { grid, start, treasure };
}

// Movement directions
const DIRECTIONS: Record<string, Position> = {
  up: [-1, 0],
  down: [1, 0],
  left: [0, -1],
  right: [0, 1]
};

describe.runIf(shouldRunIntegrationTests())('StateMachineAgent - Robot in a Maze', () => {
  let executor: LLMExecutor;

  beforeEach(async () => {
    executor = await requireTestExecutor();
    executor.setInstrumentation(new ConsoleInstrumentation());
  });

  test('robot in a maze - success', async () => {
    const { grid, start, treasure } = generateMaze(8);
    let currentPos: Position = [...start];
    let collected = false;
    let steps = 0;
    const maxSteps = 50;
    
    // Prompt generator shows ASCII map
    const promptGenerator = (params: Map<string, any>) => {
      let asciiMap = '';
      for (let i = 0; i < grid.length; i++) {
        asciiMap += grid[i].join('') + '\n';
      }
      
      let prompt = `MAZE STATE (step ${steps}):\n${asciiMap}\n`;
      if (params.has('__error')) {
        prompt += `LAST ERROR: ${params.get('__error')}\n`;
      }
      return prompt;
    };

    // Tool definitions
    const moveTool: Tool = {
      name: 'move',
      description: 'Move the robot in a direction: up, down, left, or right',
      parameters: [
        {
          name: 'direction',
          type: 'string',
          required: true,
          description: 'Direction to move the robot (up, down, left, right)'
        }
      ],
      executor: async (params: Record<string, any>) => {
        if (steps >= maxSteps) {
          throw new Error("Max steps exceeded");
        }
        steps++;
        
        const [dr, dc] = DIRECTIONS[params.direction];
        const newRow = currentPos[0] + dr;
        const newCol = currentPos[1] + dc;
        
        // Check if move is valid
        if (grid[newRow][newCol] === WALL) {
          return JSON.stringify({ error: `Cannot move ${params.direction} - wall\n` + promptGenerator(new Map<string, number>(Object.entries(params)))});
        }
        
        // Update grid
        grid[currentPos[0]][currentPos[1]] = EMPTY;
        currentPos = [newRow, newCol];
        
        // Check if on treasure
        if (newRow === treasure[0] && newCol === treasure[1]) {
          grid[newRow][newCol] = ROBOT_ON_TREASURE;
          return JSON.stringify({ status: 'Success: On treasure! Use collect tool next.' });
        }
        
        grid[newRow][newCol] = ROBOT;
        return JSON.stringify({ status: `Success: Moved ${params.direction} to [${newRow},${newCol}].\n` + promptGenerator(new Map<string, number>(Object.entries(params)))});
      }
    };
    
    const collectTool: Tool = {
      name: 'collect',
      description: 'Collect the treasure when standing on it',
      parameters: [],
      executor: async (params: Record<string, any>) => {
        if (steps > maxSteps) {
          throw new Error("Max steps exceeded");
        }
        if (currentPos[0] === treasure[0] && currentPos[1] === treasure[1]) {
          collected = true;
          executor.clearTools();
          return JSON.stringify({ status: 'Treasure collected! Mission success!' });
        } else {
          steps++;
          return JSON.stringify({ error: 'No treasure here to collect!\n' + promptGenerator(new Map<string, number>(Object.entries(params)))});
        }
      }
    };
    
    
    // State configuration
    const states: AgentState[] = [
      {
        name: 'navigate',
        description: 'Navigate to the treasure and collect it when in place',
        tools: [moveTool],
        transitions: [
          {
            name: 'collect',
            target: 'navigate',
            condition: async () => currentPos[0] === treasure[0] && currentPos[1] === treasure[1] && !collected,
            handlers: [
              async (params, _agent) => {
                const result = await collectTool.executor(Object.fromEntries(params));
                return typeof result === 'string' ? result : result.content;
              }
            ],
            visibleToLLM: true
          },
          {
            name: 'finish',
            target: 'collected',
            condition: async () => collected,
            visibleToLLM: false
          }
        ],
        type: 'semi-auto'
      },
      {
        name: 'collected',
        description: 'Treasure collected!',
        tools: [],
        transitions: [],
        type: 'auto'
      }
    ];
    
    // Enhanced system prompt for the agent
    const systemPrompt = `You are a maze-solving robot. Your goal is to find the treasure denoted on the map by $ and collect it.
You'll receive updated map states showing:
- '#' = Walls - cannot move through them
- '@' = Your current position
- '$' = Treasure location
- '&' = You on treasure (ready to collect)

You have maximum ${maxSteps} moves to find the treasure. Plan your route, avoid walls, when you bump into a wall, try another direction. Each move moves you one cell on the map.

You will get an updated view of the map after each successful move, USE IT. Only the map from your last step is the current one!

A collect tool will become available when you reach the treasure - do not assume you have collected the treasure until you have called it and gotten confirmation.
ONLY USE THE collect TOOL WHEN IT IS AVAILABLE. IF IT IS NOT, IT MEANS YOU HAVE NOT REACHED THE TREASURE.
The treasure being collected will be confirmed by the tool. IMPORTANT: If the treasure symbol appears on the map ('$'), it means the treasure has not yet been collected. 
You have to be on the same cell as the treasure (both '@' and '$' will be then replaced by '&') to collect it.
NEVER claim by yourself that you have collected the treasure. The tool will automatically mark that. Move around until you actually can perform the 'collect' action.

ALWAYS call a tool even if you feel you are stuck, you might be interpreting something wrong. A new place can be helpful for getting a fresh sight.`;
    
    const agent = new StateMachineAgent(
      states,
      'navigate',
      maxSteps,
      [],
      executor,
      'MazeRobot',
      (state, params) => promptGenerator(params), 
      undefined,
      true
    );
    agent.getExecutor().setSystemPrompt(systemPrompt);
    
    // Debug: Show available tools before execution
    console.log('Available tools before execution:', executor.listTools().map(t => t.name));
    
    // Execute the agent
    await agent.execute();
    
    // Debug: Show available tools after execution
    console.log('Available tools after execution:', executor.listTools().map(t => t.name));
    
    // Verify success
    expect(collected).toBe(true);
    console.log(`Maze solved in ${steps} steps`);
    
    // Additional debugging
    console.log('Final agent state:', agent.getCurrentState());
    console.log('Collected status:', collected);
    console.log('Current position:', currentPos);
    console.log('Treasure position:', treasure);
  }, getTestTimeout());

  test('robot in a maze - failure', async () => {
    const grid: Cell[][] = [
        ['#','#','#','#','#','#','#','#'],
        ['#','@','#','$','#','#','#','#'],
        ['#','#','#','#','#','#','#','#'],
        ['#',' ',' ',' ',' ',' ',' ','#'],
        ['#',' ','#',' ','#','#',' ','#'],
        ['#',' ','#',' ',' ','#',' ','#'],
        ['#',' ',' ',' ','#',' ',' ','#'],
        ['#','#','#','#','#','#','#','#']
    ];
    const start: Position = [1, 1];
    const _treasure: Position = [1, 3];
    let _currentPos: Position = [...start];
    let failed = false;

    const failTool: Tool = {
        name: 'fail',
        description: 'Call this tool when the maze is unsolvable.',
        parameters: [],
        executor: async () => {
            failed = true;
            executor.clearTools();
            return JSON.stringify({ status: 'Maze is unsolvable.' });
        }
    };

    const states: AgentState[] = [
      {
        name: 'navigate',
        description: 'Navigate to the treasure',
        tools: [failTool],
        transitions: [],
        type: 'llm'
      }
    ];

    const agent = new StateMachineAgent(states, 'navigate', 5, [], executor, 'Failer Agent', undefined, undefined, true);
    agent.setInstrumentation(new ConsoleInstrumentation());
    await agent.execute({ prompt: `MAZE STATE:\n${grid.map(r => r.join('')).join('\n')}\nYou are trapped. The treasure is unreachable. Call the fail tool.` });

    expect(failed).toBe(true);
  }, getTestTimeout());
});
