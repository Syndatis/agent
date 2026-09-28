# REST API Documentation for Server

This document details the REST API endpoints defined in `server/main.ts`.

## Production deployment

Set a high-entropy `SESSION_SECRET` of at least 32 characters. HTTP sessions
are stored persistently in `~/.synagent/http_sessions.sqlite` with mode `0600`;
tests alone use the in-memory store.

In production the server trusts exactly one fronting proxy by default so an
HTTPS terminator's `X-Forwarded-Proto: https` reaches Express and the secure
session cookie is emitted. Set `TRUST_PROXY` to a positive hop count, one of
`loopback`, `linklocal`, or `uniquelocal`, or an explicit comma-separated
IP/CIDR list when the deployment topology differs. Never use `TRUST_PROXY=true`.

The Node listener also supports direct HTTPS when both `SYNDATIS_TLS_CERT_FILE`
and `SYNDATIS_TLS_KEY_FILE` point to the certificate chain and private key. For
Claude Code and Codex knowledge access, set `SYNDATIS_KB_MCP_URL` to the reachable
HTTPS endpoint ending in `/api/mcp/knowledge`. See
[Shared knowledge MCP](workspace-coordination.md#shared-knowledge-mcp) for
transport, authentication, proxy, and local sidecar configuration.

## 1. Create Session

Creates a new session for API interaction. Requires a valid API key.

* **HTTP Method:** `POST`
* **Full Path:** `/api/sessions`
* **Description:** Initializes a new session, returning a `sessionId` that must be used in subsequent requests for session-based operations. Authentication is performed via an API key provided in the `X-API-Key` header.

### 1.1. Request Headers

* `X-API-Key` (string, **required**): The API key for authentication.

### 1.2. Request Body

None.

### 1.3. Responses

* **201 Created**
  * Description: Session successfully created.
  * Example Body:

```json
{
  "sessionId": "a1b2c3d4-e5f6-7890-1234-567890abcdef"
}
```

* **400 Bad Request**
  * Description: The `X-API-Key` header is missing.
  * Example Body:

```json
{
  "error": "API key is required in X-API-Key header"
}
```

* **401 Unauthorized**
  * Description: The provided API key is invalid.
  * Example Body:

```json
{
  "error": "Invalid API key"
}
```

* **500 Internal Server Error**
  * Description: A server-side error occurred (e.g., database issue).
  * Example Body:

```json
{
  "error": "An internal server error occurred."
}
```

or

```json
{
  "error": "A database error occurred."
}
```

---

## 2. Create Agent

Creates and activates an agent instance within a given session.

* **HTTP Method:** `POST`
* **Full Path:** `/api/sessions/:sessionId/agents`
* **Description:** Instantiates a configured agent (for example, `workflowAgent`) and associates it with the current session. The `sessionId` from the path must correspond to an active session.

### 2.1. Request Headers

* `X-Session-Id` (string, **required**): The session ID obtained from the "Create Session" endpoint. (Note: While the endpoint path includes `:sessionId`, the `validateSession` middleware primarily checks this header. It's good practice to ensure consistency or rely on the header as the primary source for session validation logic).

### 2.2. Path Parameters

* `:sessionId` (string, **required**): The ID of the active session.

### 2.3. Request Body

* Content-Type: `application/json`
* Example:

```json
{
  "agentId": "workflowAgent"
}
```

* Fields:
  * `agentId` (string, **required**): The registration identifier from `agent-handlers.json`.

### 2.4. Responses

* **201 Created**
  * Description: Agent successfully created and associated with the session.
  * Example Body:

```json
{
  "message": "Workflow Agent instance b2c3d4e5-f6g7-8901-2345-67890abcdef1 created.",
  "agentInstanceId": "b2c3d4e5-f6g7-8901-2345-67890abcdef1",
  "agentId": "workflowAgent"
}
```

* **400 Bad Request**
  * Description: Invalid request, e.g., `agentId` missing or invalid.
  * Example Bodies:

```json
{
  "error": "agentId is required in the request body."
}
```

```json
{
  "error": "Invalid agentId: unknownAgent. Not found in available agents."
}
```

```json
{
  "error": "Agent type for agentId 'someAgent' not implemented."
}
```

* **401 Unauthorized** (from `validateSession` middleware)
  * Description: The `X-Session-Id` header is missing or the URL parameter `sessionId` is missing where expected by middleware.
  * Example Body:

```json
{
  "error": "Session ID is required in X-Session-Id header or URL parameter."
}
```

* **403 Forbidden** (from `validateSession` middleware)
  * Description: The provided session ID is invalid or has expired.
  * Example Body:

```json
{
  "error": "Invalid or expired session ID."
}
```

* **500 Internal Server Error**
  * Description: A server-side error occurred during agent instantiation or if session data was unexpectedly not found after validation.
  * Example Body:

```json
{
  "error": "An internal server error occurred."
}
```

or

```json
{
  "error": "Session data not found after validation."
}
```

---

## 3. Execute Command

Executes a command using the active agent instance within a session.

* **HTTP Method:** `POST`
* **Full Path:** `/api/sessions/:sessionId/agents/:agentInstanceId/execute`
* **Description:** Sends a command (either text or WAV audio) to the specified agent instance for processing. The result includes the processed text and language information.

### Request Headers

* `X-Session-Id` (string, **required**): The session ID. (Handled by `validateSession` middleware).

### Path Parameters

* `:sessionId` (string, **required**): The ID of the active session.
* `:agentInstanceId` (string, **required**): The ID of the active agent instance (obtained from the "Create Agent" endpoint).

### Request Body

* Content-Type: `application/json`
* Example (for text command):

```json
{
  "commandType": "text",
  "commandPayload": "Hello, world!"
}
```

* Example (for WAV command):

```json
{
  "commandType": "wav",
  "commandPayload": "UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAAABkYXRhAAAAAA=="
}
```

* Fields:
  * `commandType` (string, **required**): Specifies the type of command. Must be either `"text"` or `"wav"`.
  * `commandPayload` (string, **required**):
    * If `commandType` is `"text"`, this is the text string to be processed.
    * If `commandType` is `"wav"`, this is a base64 encoded string of the WAV audio file.

### Responses

* **200 OK**
  * Description: Command successfully executed by the agent.
  * Example Body:

```json
{
  "resultText": "Bonjour le monde!",
  "originalQueryLanguage": "en",
  "responseLanguage": "fr"
}
```

* **400 Bad Request**
  * Description: Invalid request parameters or payload.
  * Example Bodies:

```json
{
  "error": "commandType and commandPayload are required."
}
```

```json
{
  "error": "For text commandType, commandPayload must be a string."
}
```

```json
{
  "error": "Input text from commandPayload cannot be empty or just whitespace for text commandType."
}
```

```json
{
  "error": "For wav commandType, commandPayload must be a base64 encoded string."
}
```

```json
{
  "error": "Invalid commandType. Must be \"text\" or \"wav\"."
}
```

```json
{
  "error": "Input text could not be processed from commandPayload."
}
```

* **401 Unauthorized** (from `validateSession` middleware)
  * Description: The `X-Session-Id` header is missing.
  * Example Body:

```json
{
  "error": "Session ID is required in X-Session-Id header or URL parameter."
}
```

* **403 Forbidden**
  * Description: Access denied due to session issues or agent mismatch.
  * Example Bodies:
    * (from `validateSession` middleware)

```json
{
  "error": "Invalid or expired session ID."
}
```

* No active agent in the current session.

```json
{
  "error": "No active agent in this session."
}
```

* The `agentInstanceId` in the path does not match the active agent's instance ID in the session.

```json
{
  "error": "Agent instance ID mismatch."
}
```

* **500 Internal Server Error**
  * Description: A server-side error occurred during command execution.
  * Example Bodies:
    * Error during WAV processing or transcription:

```json
{
  "error": "Failed to process audio input.",
  "details": "Specific error message from transcription process"
}
```

* Agent returned an unexpected response format:

```json
{
  "error": "Agent returned an unexpected response format."
}
```

* General server error:

```json
{
  "error": "An internal server error occurred."
}
