# State Machine Schema Updates

This document outlines the planned updates to the state-machine.schema.json file to include new state types, transition types, and handlers.

## New State Types

### DirectoryIteratorState
```json
{
  "type": "object",
  "properties": {
    "directoryPath": {
      "type": "string",
      "description": "The path to the directory to iterate through"
    },
    "recursive": {
      "type": "boolean",
      "description": "Whether to iterate recursively",
      "default": false
    },
    "filter": {
      "type": "string",
      "description": "A filter function to apply to files/directories (optional)"
    },
    "iteratorParam": {
      "type": "string",
      "description": "The parameter name to store the current file/directory path"
    },
    "repeatTransition": {
      "type": "string",
      "description": "The name of the state to transition to for each file/directory"
    },
    "finishTransition": {
      "type": "string",
      "description": "The name of the state to transition to when iteration is complete"
    }
  },
  "required": ["directoryPath", "iteratorParam", "repeatTransition", "finishTransition"]
}
```

### FileIteratorState
```json
{
  "type": "object",
  "properties": {
    "filePath": {
      "type": "string",
      "description": "The path to the file to iterate through"
    },
    "iteratorParam": {
      "type": "string",
      "description": "The parameter name to store the current line"
    },
    "skipEmptyLines": {
      "type": "boolean",
      "description": "Whether to skip empty lines",
      "default": false
    },
    "repeatTransition": {
      "type": "string",
      "description": "The name of the state to transition to for each line"
    },
    "finishTransition": {
      "type": "string",
      "description": "The name of the state to transition to when iteration is complete"
    }
  },
  "required": ["filePath", "iteratorParam", "repeatTransition", "finishTransition"]
}
```

### ApiCallState
```json
{
  "type": "object",
  "properties": {
    "url": {
      "type": "string",
      "description": "The URL to call"
    },
    "method": {
      "type": "string",
      "description": "The HTTP method",
      "enum": ["GET", "POST", "PUT", "DELETE", "PATCH"],
      "default": "GET"
    },
    "headers": {
      "type": "object",
      "description": "HTTP headers to include",
      "additionalProperties": {
        "type": "string"
      }
    },
    "body": {
      "description": "Request body"
    },
    "responseParam": {
      "type": "string",
      "description": "The parameter name to store the API response"
    },
    "successTransition": {
      "type": "string",
      "description": "The name of the state to transition to on success"
    },
    "errorTransition": {
      "type": "string",
      "description": "The name of the state to transition to on error"
    }
  },
  "required": ["url", "responseParam", "successTransition", "errorTransition"]
}
```

### CommandExecutionState
```json
{
  "type": "object",
  "properties": {
    "command": {
      "type": "string",
      "description": "The command to execute"
    },
    "args": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "description": "Command arguments"
    },
    "workingDirectory": {
      "type": "string",
      "description": "Working directory for the command"
    },
    "outputParam": {
      "type": "string",
      "description": "The parameter name to store the command output"
    },
    "successTransition": {
      "type": "string",
      "description": "The name of the state to transition to on success"
    },
    "errorTransition": {
      "type": "string",
      "description": "The name of the state to transition to on error"
    }
  },
  "required": ["command", "outputParam", "successTransition", "errorTransition"]
}
```

### DataStorageState
```json
{
  "type": "object",
  "properties": {
    "data": {
      "description": "The data to store"
    },
    "storageKey": {
      "type": "string",
      "description": "The key to store the data under"
    },
    "persistent": {
      "type": "boolean",
      "description": "Whether to store data persistently",
      "default": false
    },
    "successTransition": {
      "type": "string",
      "description": "The name of the state to transition to after storing data"
    }
  },
  "required": ["data", "storageKey", "successTransition"]
}
```

### TodoListState
```json
{
  "type": "object",
  "properties": {
    "todoList": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "description": "The TODO list to process"
    },
    "itemParam": {
      "type": "string",
      "description": "The parameter name to store the current TODO item"
    },
    "repeatTransition": {
      "type": "string",
      "description": "The name of the state to transition to for each TODO item"
    },
    "finishTransition": {
      "type": "string",
      "description": "The name of the state to transition to when all items are processed"
    }
  },
  "required": ["todoList", "itemParam", "repeatTransition", "finishTransition"]
}
```

## Updated State Class Enum

The `class` enum in the state definition needs to be updated to include the new state types:

```json
"class": {
  "type": "string",
  "description": "The class name of the state implementation.",
  "enum": [
    "AutomaticDecisionState",
    "ConditionalAgentState",
    "DecisionState",
    "ForeachAgentState",
    "RepeatUntilDone",
    "RepeatUntilExit",
    "RetryAgentState",
    "DirectoryIteratorState",
    "FileIteratorState",
    "ApiCallState",
    "CommandExecutionState",
    "DataStorageState",
    "TodoListState"
  ]
}
```

## New Handler Types

### DirectoryIteratorHandler
```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "enum": ["DirectoryIteratorHandler"]
    },
    "params": {
      "type": "object",
      "properties": {
        "directoryPath": {
          "type": "string",
          "description": "The path to the directory to iterate through"
        },
        "recursive": {
          "type": "boolean",
          "description": "Whether to iterate recursively",
          "default": false
        },
        "filter": {
          "type": "string",
          "description": "A filter function to apply to files/directories (optional)"
        },
        "iteratorParam": {
          "type": "string",
          "description": "The parameter name to store the current file/directory path"
        }
      },
      "required": ["directoryPath", "iteratorParam"]
    }
  },
  "required": ["name", "params"]
}
```

### FileIteratorHandler
```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "enum": ["FileIteratorHandler"]
    },
    "params": {
      "type": "object",
      "properties": {
        "filePath": {
          "type": "string",
          "description": "The path to the file to iterate through"
        },
        "iteratorParam": {
          "type": "string",
          "description": "The parameter name to store the current line"
        },
        "skipEmptyLines": {
          "type": "boolean",
          "description": "Whether to skip empty lines",
          "default": false
        }
      },
      "required": ["filePath", "iteratorParam"]
    }
  },
  "required": ["name", "params"]
}
```

### ApiCallHandler
```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "enum": ["ApiCallHandler"]
    },
    "params": {
      "type": "object",
      "properties": {
        "url": {
          "type": "string",
          "description": "The URL to call"
        },
        "method": {
          "type": "string",
          "description": "The HTTP method",
          "enum": ["GET", "POST", "PUT", "DELETE", "PATCH"],
          "default": "GET"
        },
        "headers": {
          "type": "object",
          "description": "HTTP headers to include",
          "additionalProperties": {
            "type": "string"
          }
        },
        "body": {
          "description": "Request body"
        },
        "responseParam": {
          "type": "string",
          "description": "The parameter name to store the API response"
        },
        "successTransition": {
          "type": "string",
          "description": "The transition to take on success"
        },
        "errorTransition": {
          "type": "string",
          "description": "The transition to take on error"
        }
      },
      "required": ["url", "responseParam", "successTransition", "errorTransition"]
    }
  },
  "required": ["name", "params"]
}
```

### CommandExecutionHandler
```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "enum": ["CommandExecutionHandler"]
    },
    "params": {
      "type": "object",
      "properties": {
        "command": {
          "type": "string",
          "description": "The command to execute"
        },
        "args": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Command arguments"
        },
        "workingDirectory": {
          "type": "string",
          "description": "Working directory for the command"
        },
        "outputParam": {
          "type": "string",
          "description": "The parameter name to store the command output"
        },
        "successTransition": {
          "type": "string",
          "description": "The transition to take on success"
        },
        "errorTransition": {
          "type": "string",
          "description": "The transition to take on error"
        }
      },
      "required": ["command", "outputParam", "successTransition", "errorTransition"]
    }
  },
  "required": ["name", "params"]
}
```

### DataStorageHandler
```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "enum": ["DataStorageHandler"]
    },
    "params": {
      "type": "object",
      "properties": {
        "data": {
          "description": "The data to store"
        },
        "storageKey": {
          "type": "string",
          "description": "The key to store the data under"
        },
        "persistent": {
          "type": "boolean",
          "description": "Whether to store data persistently",
          "default": false
        }
      },
      "required": ["data", "storageKey"]
    }
  },
  "required": ["name", "params"]
}
```

### DataRetrievalHandler
```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "enum": ["DataRetrievalHandler"]
    },
    "params": {
      "type": "object",
      "properties": {
        "storageKey": {
          "type": "string",
          "description": "The key of the data to retrieve"
        },
        "targetParam": {
          "type": "string",
          "description": "The parameter name to store the retrieved data"
        },
        "persistent": {
          "type": "boolean",
          "description": "Whether to retrieve from persistent storage",
          "default": false
        }
      },
      "required": ["storageKey", "targetParam"]
    }
  },
  "required": ["name", "params"]
}
```

### DataUpdateHandler
```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "enum": ["DataUpdateHandler"]
    },
    "params": {
      "type": "object",
      "properties": {
        "storageKey": {
          "type": "string",
          "description": "The key of the data to update"
        },
        "updateFunction": {
          "type": "string",
          "description": "A function to update the data"
        },
        "persistent": {
          "type": "boolean",
          "description": "Whether to update in persistent storage",
          "default": false
        }
      },
      "required": ["storageKey", "updateFunction"]
    }
  },
  "required": ["name", "params"]
}
```

### TodoListHandler
```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "enum": ["TodoListHandler"]
    },
    "params": {
      "type": "object",
      "properties": {
        "todoList": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "The TODO list to process"
        },
        "itemParam": {
          "type": "string",
          "description": "The parameter name to store the current TODO item"
        },
        "doneParam": {
          "type": "string",
          "description": "The parameter name to track completion status"
        }
      },
      "required": ["todoList", "itemParam"]
    }
  },
  "required": ["name", "params"]
}
```

## Updated Handler Name Enum

The handler `name` enum needs to be updated to include the new handler types:

```json
"name": {
  "type": "string",
  "description": "The name of the handler.",
  "enum": [
    "IncrementCounterHandler",
    "InitializeCounterHandler",
    "InitializeIteratorHandler",
    "SetPromptVariableHandler",
    "DirectoryIteratorHandler",
    "FileIteratorHandler",
    "ApiCallHandler",
    "CommandExecutionHandler",
    "DataStorageHandler",
    "DataRetrievalHandler",
    "DataUpdateHandler",
    "TodoListHandler"
  ]
}
```

## Config OneOf Updates

The `config` property in the state definition needs to be updated to include the new state configuration types:

```json
"config": {
  "description": "State-specific configuration parameters.",
  "oneOf": [
    { "$ref": "#/definitions/AutomaticDecisionStateConfig" },
    { "$ref": "#/definitions/ConditionalAgentStateConfig" },
    { "$ref": "#/definitions/DecisionStateConfig" },
    { "$ref": "#/definitions/ForeachAgentStateConfig" },
    { "$ref": "#/definitions/RepeatUntilDoneConfig" },
    { "$ref": "#/definitions/RepeatUntilExitConfig" },
    { "$ref": "#/definitions/RetryAgentStateConfig" },
    { "$ref": "#/definitions/DirectoryIteratorStateConfig" },
    { "$ref": "#/definitions/FileIteratorStateConfig" },
    { "$ref": "#/definitions/ApiCallStateConfig" },
    { "$ref": "#/definitions/CommandExecutionStateConfig" },
    { "$ref": "#/definitions/DataStorageStateConfig" },
    { "$ref": "#/definitions/TodoListStateConfig" }
  ]
}
```

## New Definitions

The schema needs new definitions for all the new configuration types and handler parameter types as referenced above.