# StateMachineGeneratorService Design

This document outlines the design for the StateMachineGeneratorService, which will generate state machines using an LLM based on user requirements.

## Overview

The StateMachineGeneratorService will be similar to the SystemPromptGeneratorService but focused on generating state machine configurations. It will:

1. Accept user requirements for a state machine
2. Provide the LLM with the JSON schema for StateGraphConfig
3. Provide descriptions of all available state and transition types
4. Generate a valid state machine configuration
5. Validate the generated configuration against the schema

## Architecture

```
mermaid
graph TD
    A[User Requirements] --> B[StateMachineGeneratorService]
    C[State Machine Schema] --> B
    D[State/Transition Type Descriptions] --> B
    B --> E[LLM Request]
    E --> F[LLM Response]
    F --> G[Generated State Machine Config]
    G --> H[Validation]
    H --> I[Valid Config]
    H --> J[Invalid Config - Retry]
```

## Service Interface

### Methods

#### generateStateMachine
```typescript
static async generateStateMachine(
  requirements: string,
  connectionConfig: ConnectionConfig,
  mcpServers?: string[]
): Promise<StateMachineConfiguration>
```

Parameters:
- `requirements`: User requirements describing the desired state machine
- `connectionConfig`: Connection configuration for the LLM
- `mcpServers`: Optional list of MCP server names to include tools from

Returns:
- Promise resolving to a valid StateMachineConfiguration

## Implementation Details

### Schema Provisioning

The service will provide the LLM with:
1. The JSON schema for StateGraphConfig from `state-machine.schema.json`
2. Descriptions of all seven current state types (see `state-machine.ts` / `state-machine.schema.json`):
   - SimpleTask
   - Foreach
   - Decision (mode: auto | manual)
   - HumanInTheLoop
   - Operation
   - Subagent
   - End
   (The older `*AgentState` / `RepeatUntil*` class names predate the 7-type factory and are no longer used.)
3. Descriptions of all available transition types and handlers

### Prompt Construction

The generation prompt will include:
1. User requirements
2. JSON schema for StateGraphConfig
3. Descriptions of state types with examples
4. Descriptions of transition types and handlers with examples
5. Instructions for generating a valid state machine configuration

### Validation

The service will validate generated configurations:
1. Against the JSON schema
2. For logical consistency
3. For completeness (required fields, transitions, etc.)

### Error Handling

The service will handle:
1. LLM generation failures
2. Validation failures with retry logic
3. Network timeouts
4. Invalid configurations with user-friendly error messages

## Dependencies

- LLMExecutor for making requests to the LLM
- ConnectionService for managing LLM connections
- MCPClientWrapper for accessing tool descriptions
- JSON schema validator for validating generated configurations