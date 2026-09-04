# StateBasedAgentFactory Updates

This document outlines the planned updates to the StateBasedAgentFactory to support the new state types and handlers.

## New State Class Imports

The factory needs to import the new state classes:

```typescript
import {
  DirectoryIteratorState,
  FileIteratorState,
  ApiCallState,
  CommandExecutionState,
  DataStorageState,
  TodoListState
} from './states/index.js';
```

## New Handler Imports

The factory needs to import the new handler functions:

```typescript
import {
  DirectoryIteratorHandler,
  FileIteratorHandler,
  ApiCallHandler,
  CommandExecutionHandler,
  DataStorageHandler,
  DataRetrievalHandler,
  DataUpdateHandler,
  TodoListHandler
} from './handlers/index.js';
```

## Updated StateClass Type

The `StateClass` type needs to be updated to include the new state types:

```typescript
type StateClass = 
    | 'AutomaticDecisionState'
    | 'ConditionalAgentState'
    | 'DecisionState'
    | 'ForeachAgentState'
    | 'RepeatUntilDone'
    | 'RepeatUntilExit'
    | 'RetryAgentState'
    | 'DirectoryIteratorState'
    | 'FileIteratorState'
    | 'ApiCallState'
    | 'CommandExecutionState'
    | 'DataStorageState'
    | 'TodoListState';
```

## New State Configuration Types

New interfaces need to be defined for the configuration of each new state type:

```typescript
interface DirectoryIteratorStateConfig {
    directoryPath: string;
    recursive?: boolean;
    filter?: string;
    iteratorParam: string;
    repeatTransition: string;
    finishTransition: string;
}

interface FileIteratorStateConfig {
    filePath: string;
    iteratorParam: string;
    skipEmptyLines?: boolean;
    repeatTransition: string;
    finishTransition: string;
}

interface ApiCallStateConfig {
    url: string;
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
    headers?: Record<string, string>;
    body?: any;
    responseParam: string;
    successTransition: string;
    errorTransition: string;
}

interface CommandExecutionStateConfig {
    command: string;
    args?: string[];
    workingDirectory?: string;
    outputParam: string;
    successTransition: string;
    errorTransition: string;
}

interface DataStorageStateConfig {
    data: any;
    storageKey: string;
    persistent?: boolean;
    successTransition: string;
}

interface TodoListStateConfig {
    todoList: string[];
    itemParam: string;
    repeatTransition: string;
    finishTransition: string;
}

type StateConfig = 
    | AutomaticDecisionStateConfig 
    | ConditionalAgentStateConfig 
    | DecisionStateConfig 
    | ForeachAgentStateConfig 
    | RepeatUntilDoneConfig 
    | RepeatUntilExitConfig 
    | RetryAgentStateConfig
    | DirectoryIteratorStateConfig
    | FileIteratorStateConfig
    | ApiCallStateConfig
    | CommandExecutionStateConfig
    | DataStorageStateConfig
    | TodoListStateConfig;
```

## Updated createState Method

The `createState` method needs to be updated to handle the new state types:

```typescript
private createState(stateDef: State, allTransitions: Transition[], agent: StateMachineAgent): AgentState {
    const transitions: StateTransition[] = allTransitions
        .filter(t => t.source === stateDef.name)
        .map(t => this.createTransition(t));

    let state: AgentState;

    switch (stateDef.class) {
        case 'AutomaticDecisionState':
            state = new states.AutomaticDecisionState(stateDef.name, transitions);
            break;
        case 'ConditionalAgentState':
            const trueTransition = (stateDef.config as ConditionalAgentStateConfig).trueTransition;
            const falseTransition = (stateDef.config as ConditionalAgentStateConfig).falseTransition;
            const condition = _createConditionFunction((stateDef.config as ConditionalAgentStateConfig).condition);
            state = new states.ConditionalAgentState(stateDef.name, condition, trueTransition, falseTransition);
            break;
        case 'DecisionState':
            const possibleTransitions = transitions.map(t => t.target);
            state = new states.DecisionState(stateDef.name, possibleTransitions, (stateDef.config as DecisionStateConfig).decisionParameter);
            break;
        case 'ForeachAgentState':
            state = new states.ForeachAgentState(
                stateDef.name,
                (stateDef.config as ForeachAgentStateConfig).collectionParam,
                (stateDef.config as ForeachAgentStateConfig).iteratorParam,
                (stateDef.config as ForeachAgentStateConfig).repeatTransition,
                (stateDef.config as ForeachAgentStateConfig).finishTransition
            );
            break;
        case 'RepeatUntilDone':
            state = new states.RepeatUntilDone(
                stateDef.name,
                [], // No tools are defined in the schema for this state
                (stateDef.config as RepeatUntilDoneConfig).repeatTransition,
                (stateDef.config as RepeatUntilDoneConfig).exitTransition,
                _createConditionFunction((stateDef.config as RepeatUntilDoneConfig).doneCondition)
            );
            break;
        case 'RepeatUntilExit':
            state = new states.RepeatUntilExit(
                stateDef.name,
                [], // No tools are defined in the schema for this state
                (stateDef.config as RepeatUntilExitConfig).repeatTransition,
                (stateDef.config as RepeatUntilExitConfig).exitTransition,
                (stateDef.config as RepeatUntilExitConfig).exitParameter
            );
            break;
        case 'RetryAgentState':
            state = new states.RetryAgentState(
                stateDef.name,
                (stateDef.config as RetryAgentStateConfig).maxRetries,
                (stateDef.config as RetryAgentStateConfig).retryTransition,
                (stateDef.config as RetryAgentStateConfig).failureTransition,
                (stateDef.config as RetryAgentStateConfig).successTransition
            );
            break;
        case 'DirectoryIteratorState':
            state = new states.DirectoryIteratorState(
                stateDef.name,
                (stateDef.config as DirectoryIteratorStateConfig).directoryPath,
                (stateDef.config as DirectoryIteratorStateConfig).iteratorParam,
                (stateDef.config as DirectoryIteratorStateConfig).repeatTransition,
                (stateDef.config as DirectoryIteratorStateConfig).finishTransition,
                (stateDef.config as DirectoryIteratorStateConfig).recursive,
                (stateDef.config as DirectoryIteratorStateConfig).filter
            );
            break;
        case 'FileIteratorState':
            state = new states.FileIteratorState(
                stateDef.name,
                (stateDef.config as FileIteratorStateConfig).filePath,
                (stateDef.config as FileIteratorStateConfig).iteratorParam,
                (stateDef.config as FileIteratorStateConfig).repeatTransition,
                (stateDef.config as FileIteratorStateConfig).finishTransition,
                (stateDef.config as FileIteratorStateConfig).skipEmptyLines
            );
            break;
        case 'ApiCallState':
            state = new states.ApiCallState(
                stateDef.name,
                (stateDef.config as ApiCallStateConfig).url,
                (stateDef.config as ApiCallStateConfig).responseParam,
                (stateDef.config as ApiCallStateConfig).successTransition,
                (stateDef.config as ApiCallStateConfig).errorTransition,
                (stateDef.config as ApiCallStateConfig).method,
                (stateDef.config as ApiCallStateConfig).headers,
                (stateDef.config as ApiCallStateConfig).body
            );
            break;
        case 'CommandExecutionState':
            state = new states.CommandExecutionState(
                stateDef.name,
                (stateDef.config as CommandExecutionStateConfig).command,
                (stateDef.config as CommandExecutionStateConfig).outputParam,
                (stateDef.config as CommandExecutionStateConfig).successTransition,
                (stateDef.config as CommandExecutionStateConfig).errorTransition,
                (stateDef.config as CommandExecutionStateConfig).args,
                (stateDef.config as CommandExecutionStateConfig).workingDirectory
            );
            break;
        case 'DataStorageState':
            state = new states.DataStorageState(
                stateDef.name,
                (stateDef.config as DataStorageStateConfig).data,
                (stateDef.config as DataStorageStateConfig).storageKey,
                (stateDef.config as DataStorageStateConfig).successTransition,
                (stateDef.config as DataStorageStateConfig).persistent
            );
            break;
        case 'TodoListState':
            state = new states.TodoListState(
                stateDef.name,
                (stateDef.config as TodoListStateConfig).todoList,
                (stateDef.config as TodoListStateConfig).itemParam,
                (stateDef.config as TodoListStateConfig).repeatTransition,
                (stateDef.config as TodoListStateConfig).finishTransition
            );
            break;
        default:
            // A generic state for other cases.
            state = {
                name: stateDef.name,
                description: stateDef.description,
                type: stateDef.type,
                tools: [],
                transitions: transitions,
            };
    }

    // Set type from configuration
    state.type = stateDef.type;

    // Enforce errorRecoveryTransition for non-automatic states
    if (state.type !== 'auto' && !stateDef.errorRecoveryTransition) {
        throw new Error(`State ${stateDef.name} is non-automatic and requires an errorRecoveryTransition`);
    }
    state.errorRecoveryTransition = stateDef.errorRecoveryTransition;

    const transitionTools = transitions.filter(t => t.visibleToLLM !== false) // Only include transitions visible to LLM
        .map(t => this.createTransitionTool(t, agent));
    state.tools.push(...transitionTools);

    return state;
}
```

## Updated createHandler Method

The `createHandler` method needs to be updated to handle the new handler types:

```typescript
private createHandler(handlerDef: any): TransitionHandler {
    switch (handlerDef.name) {
        case 'IncrementCounterHandler':
            return handlers.IncrementCounterHandler(handlerDef.params.counterName, handlerDef.params.incrementBy);
        case 'InitializeCounterHandler':
            return handlers.InitializeCounterHandler(handlerDef.params.counterName, handlerDef.params.initialValue);
        case 'InitializeIteratorHandler':
            return handlers.InitializeIteratorHandler(handlerDef.params.collectionName, handlerDef.params.iteratorName);
        case 'SetPromptVariableHandler':
            return handlers.SetPromptVariableHandler(handlerDef.params.variableName, handlerDef.params.value);
        case 'DirectoryIteratorHandler':
            return handlers.DirectoryIteratorHandler(
                handlerDef.params.directoryPath,
                handlerDef.params.iteratorParam,
                handlerDef.params.recursive,
                handlerDef.params.filter
            );
        case 'FileIteratorHandler':
            return handlers.FileIteratorHandler(
                handlerDef.params.filePath,
                handlerDef.params.iteratorParam,
                handlerDef.params.skipEmptyLines
            );
        case 'ApiCallHandler':
            return handlers.ApiCallHandler(
                handlerDef.params.url,
                handlerDef.params.responseParam,
                handlerDef.params.successTransition,
                handlerDef.params.errorTransition,
                handlerDef.params.method,
                handlerDef.params.headers,
                handlerDef.params.body
            );
        case 'CommandExecutionHandler':
            return handlers.CommandExecutionHandler(
                handlerDef.params.command,
                handlerDef.params.outputParam,
                handlerDef.params.successTransition,
                handlerDef.params.errorTransition,
                handlerDef.params.args,
                handlerDef.params.workingDirectory
            );
        case 'DataStorageHandler':
            return handlers.DataStorageHandler(
                handlerDef.params.data,
                handlerDef.params.storageKey,
                handlerDef.params.persistent
            );
        case 'DataRetrievalHandler':
            return handlers.DataRetrievalHandler(
                handlerDef.params.storageKey,
                handlerDef.params.targetParam,
                handlerDef.params.persistent
            );
        case 'DataUpdateHandler':
            return handlers.DataUpdateHandler(
                handlerDef.params.storageKey,
                handlerDef.params.updateFunction,
                handlerDef.params.persistent
            );
        case 'TodoListHandler':
            return handlers.TodoListHandler(
                handlerDef.params.todoList,
                handlerDef.params.itemParam,
                handlerDef.params.doneParam
            );
        default:
            throw new Error(`Unknown handler type: ${handlerDef.name}`);
    }
}
```

## Updated Validation

The validation logic needs to be updated to handle the new state types, particularly ensuring that any new non-automatic states have an errorRecoveryTransition defined.