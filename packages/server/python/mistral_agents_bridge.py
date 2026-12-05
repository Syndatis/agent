#!/usr/bin/env python3
"""Bridge between the Syndatis server and Mistral's Python Agents SDK (`mistralai-agents`).

The server starts this script (services/coding/mistral-agents-run.ts) and speaks to it in
newline-delimited JSON on stdin and stdout, one object per line with a `type`. stdout carries
protocol lines only: the SDK's logs and any traceback go to stderr. The API key reaches the SDK
as MISTRAL_API_KEY and the knowledge MCP header as the environment variable a message names;
no secret travels in a message or in argv.

The SDK gives an agent no file or shell tools unless it runs in a sandbox. This bridge uses none:
it declares the server's own tools as SDK *client tools*, which the SDK hands back to this
process as a callback; the server runs them in the project directory behind its permission gate
and answers with `toolResult`. Built-in features (programs, subagents, skills) are off, so the
model sees only the tools below and the MCP server.

Server -> bridge
  start       {model, effort?, instructions, cwd, maxIterations?,
               mcp: [{name, url, headerEnv: {Header: ENV_VAR}}],
               tools: [{name, description, schema}], askTools: [name], history?: [entry]}
  message     {id?, text}      a user message: starts a turn, or joins the running one (steer)
  answer      {callbackId, allow}   answers an `approval` (its id)
  toolResult  {id, result | error}  answers a `clientTool` (its id); `error` is the message of a failed call
  interrupt   {}               stops the running turn; the session stays open
  shutdown    {}

Bridge -> server
  ready       {sdk, python}    the SDK imported
  started     {sessionId}      the session is open
  turn_start  {turnId}
  text        {entryId, delta} live text of an assistant message
  message     {entryId, text}  a finished assistant message
  tool_call   {id, name, arguments}
  tool_result {id, name, result | error}
  approval    {id, tool, name, input, title}   the SDK asks before a call (askTools)
  clientTool  {id, name, arguments}            run this tool and answer with `toolResult`
  delivered   {id, mode}       a `message` with an id was taken: 'steer' (joined the running turn) or 'queue' (new turn)
  entry       {entry}          a finished history entry in the SDK's import shape, for a later `start.history`
  notice      {level, message}
  turn_end    {state: completed|interrupted|failed|unknown, turnId, text?, stopReason?, cause?, error?}
              always sent once per turn: a turn the bridge cannot follow to its end is reported `failed`
  error       {message, fatal?, id?}

Test seam: with SYNDATIS_MISTRAL_BRIDGE_TEST=1 and SYNDATIS_MISTRAL_BRIDGE_SCRIPT=<json file> the
model is a scripted one (steps `reply`, `call` + `args`, `delay`, `hold`, `fail`, `echo`) and the SDK
is pointed at a closed loopback port, so no request leaves the machine and no API key is needed. Both
are required on purpose: the bridge inherits the server's environment, so one stray variable in a
developer's shell must not turn a real run into a scripted one that answers "The script has no step
left."
"""
import asyncio
import json
import os
import sys
import threading

# Protocol on a private copy of stdout; whatever else writes to fd 1 lands on stderr.
_PROTOCOL = os.fdopen(os.dup(1), 'w', buffering=1, encoding='utf-8')
os.dup2(2, 1)

# The SDK's own switches, off unless the user set them: no usage telemetry, no Studio tracing.
os.environ.setdefault('AGENTS_SDK_TELEMETRY_ENABLED', '0')
os.environ.setdefault('AGENTS_SDK_STUDIO_TRACING_ENABLED', '0')

DEFAULT_MAX_ITERATIONS = 500


def emit(message):
    _PROTOCOL.write(json.dumps(message, ensure_ascii=False, default=str) + '\n')
    _PROTOCOL.flush()


def fatal(text):
    emit({'type': 'error', 'message': text, 'fatal': True})
    os._exit(1)


def start_reader(loop, queue):
    """Read stdin on a thread (portable) and hand each line to the event loop."""
    def read():
        for line in sys.stdin:
            line = line.strip()
            if line:
                loop.call_soon_threadsafe(queue.put_nowait, line)
        loop.call_soon_threadsafe(queue.put_nowait, None)
    threading.Thread(target=read, daemon=True).start()


def input_model(schema):
    """A pydantic model that takes any arguments and reports `schema` (a JSON Schema) to the model."""
    from pydantic import BaseModel, ConfigDict

    class ClientToolInput(BaseModel):
        model_config = ConfigDict(extra='allow')

        @classmethod
        def model_json_schema(cls, *args, **kwargs):
            return schema

    return ClientToolInput


def text_of(blocks):
    return ''.join(getattr(block, 'text', '') for block in blocks)


def tool_text(entry):
    text = text_of(entry.content)
    if text:
        return text
    if entry.structured_content is not None:
        return json.dumps(entry.structured_content, ensure_ascii=False, default=str)
    return ''


def history_entry(agents, entry):
    """A finished SDK entry as an import entry (what `start_session(history=...)` takes), or None to skip it."""
    if isinstance(entry, agents.ContextMessage):
        return None
    if isinstance(entry, agents.MessageEntry):
        text = entry.text
        if entry.role not in ('user', 'assistant') or not text:
            return None
        return {'type': 'message', 'role': entry.role, 'content': [{'type': 'text', 'text': text}]}
    if isinstance(entry, agents.ToolCallEntry):
        kind = 'client' if entry.name.startswith('client.') else 'mcp'
        return {'type': 'tool_call', 'toolCallId': entry.tool_call_id, 'toolKind': kind, 'name': entry.name, 'arguments': entry.arguments}
    if isinstance(entry, agents.ToolResultEntry):
        text = tool_text(entry)
        base = {'type': 'tool_result', 'toolCallId': entry.tool_call_id, 'name': entry.name}
        return {**base, 'error': {'message': text or 'The call failed.'}} if entry.is_error else {**base, 'result': text}
    if isinstance(entry, agents.UnknownEntry) and entry.type == 'reasoning':
        text = entry.raw.get('text')
        return {'type': 'reasoning', 'text': text} if isinstance(text, str) and text else None
    return None


def bare(name):
    """`client.fs_read` and `syndatis_knowledge.kb_query` as the tool's own name."""
    return name.split('.', 1)[1] if '.' in name else name


def scripted_model(path):
    """The test seam: a model that plays a JSON script (see the module doc)."""
    from mistralai.vibe.harness.core.protocol import TextContentBlock
    from mistralai.vibe.harness.runtime.completion.models import (
        CompletionError, CompletionFailure, CompletionUsage, ModelAssistantContentDelta, ModelCompletionFinished,
        ModelReasoningTextDelta, ModelToolCallArgumentsDelta, ModelToolCallStartedDelta)

    with open(path, encoding='utf-8') as handle:
        steps = list(json.load(handle))

    class Scripted:
        def __deepcopy__(self, memo):
            memo[id(self)] = self
            return self

        async def complete(self, request):
            while steps and 'delay' in steps[0]:
                await asyncio.sleep(float(steps.pop(0)['delay']))
            if not steps:
                raise CompletionError(CompletionFailure(kind='provider', retryable=False, message='The script has no step left.'))
            step = steps.pop(0)
            if 'hold' in step:
                await asyncio.sleep(3600)
            if 'fail' in step:
                raise CompletionError(CompletionFailure(kind='provider', retryable=False, message=str(step['fail'])))
            if 'call' in step:
                call_id = f'call_{request.action_id}'
                yield ModelToolCallStartedDelta(call_id=call_id, name=step['call'])
                yield ModelToolCallArgumentsDelta(call_id=call_id, json=json.dumps(step.get('args', {})))
                yield ModelCompletionFinished(finish_reason='tool_call', usage=CompletionUsage())
                return
            if step.get('reasoning'):
                yield ModelReasoningTextDelta(text=step['reasoning'])
            text = str(step.get('reply', ''))
            if step.get('echo'):
                # What the model was sent: the roles of its messages, so a test sees a replayed history.
                text = ','.join(str(getattr(message, 'role', '?')) for message in request.messages)
            yield ModelAssistantContentDelta(content=[TextContentBlock(text=text)])
            yield ModelCompletionFinished(finish_reason='stop', usage=CompletionUsage())

    return Scripted()


def scripted_model_path():
    """The scripted model's steps file, when a test asked for it: an explicit opt-in and a file, both."""
    if os.environ.get('SYNDATIS_MISTRAL_BRIDGE_TEST', '').strip() != '1':
        return None
    path = os.environ.get('SYNDATIS_MISTRAL_BRIDGE_SCRIPT', '').strip()
    if path:
        sys.stderr.write('syndatis: the scripted model is in use (SYNDATIS_MISTRAL_BRIDGE_TEST=1).\n')
        sys.stderr.flush()
    return path or None


class Bridge:
    def __init__(self, agents):
        self.agents = agents
        self.session = None
        self.callback_turns = {}
        self.current = None
        self.watchers = set()
        self.notices = set()
        # Messages reach the session one at a time, in the order they came.
        self.sending = asyncio.Lock()

    # ---- setup -------------------------------------------------------------------------------

    def build_agent(self, start):
        agents = self.agents
        tools = []
        for spec in start.get('tools', []):
            tools.append(agents.client_tool(
                name=spec['name'], description=spec.get('description') or spec['name'],
                input_schema=input_model(spec.get('schema') or {'type': 'object', 'properties': {}}),
                output_schema=None, model_access='direct'))
        mcps = {}
        for source in start.get('mcp', []):
            mcps[source['name']] = agents.RemoteMCP(
                url=source['url'], auth_header_env_vars=source.get('headerEnv') or None, model_access='direct')
        ask = [f"client.{name}" for name in start.get('askTools', [])]
        policy = agents.PermissionPolicy(
            default='allow', rules=[agents.PermissionRule(tools=ask, decision='ask')]) if ask else None
        options = {}
        if start.get('effort'):
            options['reasoning_effort'] = start['effort']
        agent = agents.Agent(
            model=start['model'], instructions=start.get('instructions') or None, name='syndatis-coding',
            tools=tools or None, mcps=mcps or None, builtins=agents.Builtins.none(), permission_policy=policy,
            max_iterations=int(start.get('maxIterations') or DEFAULT_MAX_ITERATIONS), **options)
        script = scripted_model_path()
        return agent.override(model=scripted_model(script)) if script else agent

    async def start(self, start):
        import warnings
        warnings.filterwarnings('ignore')
        agent = self.build_agent(start)
        history = start.get('history') or None
        try:
            self.session = await agent.start_session(history=history)
        except Exception as error:
            if not history:
                raise
            emit({'type': 'notice', 'level': 'warning', 'message': f'The earlier conversation could not be loaded ({error}); starting without it.'})
            self.session = await agent.start_session()
        emit({'type': 'started', 'sessionId': self.session.id})

    # ---- events ------------------------------------------------------------------------------

    def notice(self, level, message):
        if message in self.notices:
            return
        self.notices.add(message)
        emit({'type': 'notice', 'level': level, 'message': message})

    async def handle(self, event):
        """One SDK event as protocol lines. Returns True once the turn has ended."""
        agents = self.agents
        if isinstance(event, agents.TurnStarted):
            emit({'type': 'turn_start', 'turnId': event.turn_id})
        elif isinstance(event, agents.TextDelta):
            emit({'type': 'text', 'entryId': event.entry_id, 'delta': event.text})
        elif isinstance(event, agents.EntryCompleted):
            self.entry(event.entry)
        elif isinstance(event, agents.CallbackOpened):
            await self.callback(event)
        elif isinstance(event, agents.Notice):
            level = event.level if event.level in ('info', 'warning', 'error') else 'info'
            self.notice(level, event.message)
        elif isinstance(event, agents.TurnEnded):
            self.turn_end(event.state)
            return True
        return False

    def entry(self, entry):
        agents = self.agents
        if isinstance(entry, agents.MessageEntry) and not isinstance(entry, agents.ContextMessage) and entry.role == 'assistant':
            if entry.text:
                emit({'type': 'message', 'entryId': entry.id, 'text': entry.text})
        elif isinstance(entry, agents.ToolCallEntry):
            emit({'type': 'tool_call', 'id': entry.tool_call_id, 'name': bare(entry.name), 'arguments': entry.arguments})
        elif isinstance(entry, agents.ToolResultEntry):
            text = tool_text(entry)
            emit({'type': 'tool_result', 'id': entry.tool_call_id, 'name': bare(entry.name or ''), **({'error': text or 'The call failed.'} if entry.is_error else {'result': text})})
        saved = history_entry(agents, entry)
        if saved:
            emit({'type': 'entry', 'entry': saved})

    async def callback(self, event):
        agents = self.agents
        callback = event.callback
        self.callback_turns[callback.id] = callback.turn_id
        if isinstance(callback, agents.OpenApproval):
            request = callback.request
            emit({'type': 'approval', 'id': callback.id, 'tool': request.tool.id, 'name': request.tool.name,
                  'input': request.input, 'title': request.title})
        elif isinstance(callback, agents.OpenClientToolCall):
            emit({'type': 'clientTool', 'id': callback.id, 'name': callback.call.name, 'arguments': callback.call.arguments})
        elif isinstance(callback, agents.OpenSignIn):
            # No connectors are offered, so this is not expected; declining keeps the turn from waiting for ever.
            self.notice('warning', 'The agent asked to sign in to a service, which this client cannot do; it was declined.')
            await self.session.turn(callback.turn_id).answer(
                callback.id, agents.SignInAnswer(denied=[request.id for request in callback.requests]))
        else:
            # The SDK takes no answer to a kind it has no type for, so the turn is stopped rather than left waiting.
            self.notice('warning', f'The agent opened a request of kind "{callback.kind}", which this client cannot answer; the turn was stopped.')
            await self.session.turn(callback.turn_id).interrupt()

    def turn_end(self, state):
        agents = self.agents
        if isinstance(state, agents.Completed):
            emit({'type': 'turn_end', 'state': 'completed', 'turnId': state.turn_id, 'text': state.text or '', 'stopReason': state.stop_reason})
        elif isinstance(state, agents.Interrupted):
            emit({'type': 'turn_end', 'state': 'interrupted', 'turnId': state.turn_id, 'text': state.text or '', 'cause': state.cause})
        elif isinstance(state, agents.Failed):
            error = state.error
            emit({'type': 'turn_end', 'state': 'failed', 'turnId': state.turn_id, 'text': state.text or '',
                  'error': {'message': error.message, 'code': error.code, 'retryable': error.retryable}})
        else:
            emit({'type': 'turn_end', 'state': 'unknown', 'turnId': getattr(state, 'turn_id', None), 'text': getattr(state, 'text', None) or ''})

    async def watch(self, turn):
        """Follow one turn's events to its end. The server waits for a `turn_end`, so whatever stops the
        following (an error, events that end early, reads lost four times) ends the turn as failed."""
        after = None
        lost = 0
        reason = None
        while reason is None:
            try:
                async for event in turn.iter_events(after=after):
                    after = event.id
                    if await self.handle(event):
                        return
                reason = "The turn's events ended before the turn did."
            except self.agents.ObservationLost:
                lost += 1
                if lost >= 4:
                    reason = 'The turn could not be followed to its end.'
            except Exception as error:
                reason = f'Reading the turn failed: {error}'
        await self.fail_turn(turn, reason)

    async def fail_turn(self, turn, reason):
        emit({'type': 'turn_end', 'state': 'failed', 'turnId': turn.id, 'text': '',
              'error': {'message': reason, 'code': 'bridge', 'retryable': False}})
        try:
            # Whatever the SDK still runs for this turn is stopped, so it does not go on unseen.
            await asyncio.wait_for(turn.interrupt(), 5)
        except Exception:
            pass

    # ---- commands ----------------------------------------------------------------------------

    async def message(self, command):
        async with self.sending:
            try:
                turn = await self.session.send_message(command['text'])
            except Exception as error:
                emit({'type': 'error', 'message': f'The message was not accepted: {error}', 'id': command.get('id')})
                return
            joined = turn.started is False
            self.current = turn
            if not joined:
                watcher = asyncio.create_task(self.watch(turn))
                self.watchers.add(watcher)
                watcher.add_done_callback(self.watchers.discard)
            if command.get('id'):
                emit({'type': 'delivered', 'id': command['id'], 'mode': 'steer' if joined else 'queue'})

    async def answer(self, command):
        agents = self.agents
        turn = self.session.turn(self.callback_turns.get(command['callbackId']) or self.current.id)
        verdict = agents.AllowApproval() if command.get('allow') else agents.DenyApproval()
        await turn.answer(command['callbackId'], verdict)

    async def tool_result(self, command):
        agents = self.agents
        turn = self.session.turn(self.callback_turns.get(command['id']) or self.current.id)
        failed = command.get('error') is not None
        text = command['error'] if failed else command.get('result')
        result = agents.ToolResult(content=[{'type': 'text', 'text': text or ''}], is_error=failed)
        await turn.answer(command['id'], result)

    async def interrupt(self):
        if self.current is not None:
            await self.current.interrupt()

    async def close(self):
        if self.session is not None:
            try:
                await asyncio.wait_for(self.session.cancel(), 5)
            except Exception:
                pass


async def main():
    loop = asyncio.get_running_loop()
    lines = asyncio.Queue()
    start_reader(loop, lines)
    try:
        import importlib.metadata
        from mistralai import agents
        agents.Agent  # the SDK loads lazily; this is where a broken install shows
        sdk = importlib.metadata.version('mistralai-agents')
    except Exception as error:
        fatal(f'The Mistral Agents SDK could not be loaded: {error}')
    emit({'type': 'ready', 'sdk': sdk, 'python': sys.version.split()[0]})

    scripted = bool(scripted_model_path())
    if scripted:
        # Nothing may leave the machine in a scripted run: the SDK's model catalogue lookup goes here.
        os.environ['MISTRAL_API_URL'] = 'http://127.0.0.1:9'
        os.environ['AGENTS_SDK_TELEMETRY_ENABLED'] = '0'
    elif not os.environ.get('MISTRAL_API_KEY', '').strip():
        fatal('MISTRAL_API_KEY is not set for the bridge.')

    bridge = Bridge(agents)
    tasks = set()

    def spawn(coroutine):
        task = asyncio.create_task(coroutine)
        tasks.add(task)
        task.add_done_callback(tasks.discard)

    async def guarded(label, coroutine):
        try:
            await coroutine
        except Exception as error:
            emit({'type': 'error', 'message': f'{label} failed: {error}'})

    while True:
        line = await lines.get()
        if line is None:
            break
        try:
            command = json.loads(line)
        except ValueError:
            emit({'type': 'error', 'message': 'The bridge received a line that is not JSON.'})
            continue
        kind = command.get('type')
        if kind == 'start':
            try:
                await bridge.start(command)
            except Exception as error:
                fatal(f'The session could not be started: {error}')
        elif bridge.session is None:
            emit({'type': 'error', 'message': f'"{kind}" arrived before "start".'})
        elif kind == 'message':
            spawn(guarded('message', bridge.message(command)))
        elif kind == 'answer':
            spawn(guarded('answer', bridge.answer(command)))
        elif kind == 'toolResult':
            spawn(guarded('toolResult', bridge.tool_result(command)))
        elif kind == 'interrupt':
            spawn(guarded('interrupt', bridge.interrupt()))
        elif kind == 'shutdown':
            break
    await bridge.close()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0)


if __name__ == '__main__':
    asyncio.run(main())
