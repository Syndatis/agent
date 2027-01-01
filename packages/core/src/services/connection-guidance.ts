/**
 * What every session is told about a connection's limit, as a block of its
 * system prompt.
 *
 * Workflow runs take turns on a connection (`maxParallel`), counted by the
 * connection's id. A session that copies a connection to start more runs at
 * once passes that count and overloads the one model server behind it, so the
 * sessions themselves are told to wait.
 */

export const CONNECTION_GUIDANCE_TAG = '<connection-limits>';

export const CONNECTION_GUIDANCE = `${CONNECTION_GUIDANCE_TAG}
NEVER create, copy or repoint a model connection to get around a connection's limit, and never raise its max parallelism (\`maxParallel\`) yourself. The limit protects the model server behind the connection: a second connection to the same server adds no capacity, it only makes the runs compete and time out.
When a connection is full, QUEUE the work: start the runs on that one connection and let them wait their turn. "Waiting for connection ..." is normal operation, not a fault to fix, however long the wait; a goal to finish sooner does not change this.
This also covers scripts and controllers you write, and delegates you start. If the limit looks wrong, say so to the user and keep queueing until they change it. Create a connection only when the user asks for one.
</connection-limits>`;

/** `prompt` with the connection block added once; a prompt that has it is returned as it is. */
export function appendConnectionGuidance(prompt: string): string {
  if (prompt.includes(CONNECTION_GUIDANCE_TAG)) return prompt;
  return prompt ? `${prompt}\n\n${CONNECTION_GUIDANCE}` : CONNECTION_GUIDANCE;
}
