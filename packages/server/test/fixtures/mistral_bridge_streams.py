"""Plays the bridge's turn-following code against a stand-in for the SDK's event streams, so
the paths where a turn can stop without its own end need no SDK and no model. Run by
mistralAgentsBridgeStreams.test.ts as `python3 -I mistral_bridge_streams.py <dir of the bridge>`;
prints one JSON object: scenario name -> the protocol lines the bridge sent and what it did to the turn.
"""
import asyncio
import json
import sys
import types

sys.path.insert(0, sys.argv[1])
import mistral_agents_bridge as bridge  # noqa: E402

lines = []
bridge.emit = lambda message: lines.append(message)


class ObservationLost(Exception):
    pass


class Event:
    def __init__(self, id='e1', turn_id='t1', **fields):
        self.id = id
        self.turn_id = turn_id
        self.__dict__.update(fields)


def kind(name, *bases):
    return type(name, bases or (Event,), {})


names = ['TurnStarted', 'TextDelta', 'EntryCompleted', 'CallbackOpened', 'Notice', 'TurnEnded', 'Completed', 'Interrupted', 'Failed',
         'MessageEntry', 'ToolCallEntry', 'ToolResultEntry', 'UnknownEntry', 'OpenApproval', 'OpenClientToolCall', 'OpenSignIn']
agents = types.SimpleNamespace(**{name: kind(name) for name in names}, ObservationLost=ObservationLost)
agents.ContextMessage = kind('ContextMessage', agents.MessageEntry)
agents.SignInAnswer = lambda denied=(), connected=(): ('SignInAnswer', list(denied), list(connected))


class Turn:
    id = 't1'

    def __init__(self, streams):
        self.streams = list(streams)
        self.after = []
        self.interrupted = 0
        self.answers = []

    def iter_events(self, after=None):
        self.after.append(after)
        items = self.streams.pop(0)

        async def stream():
            for item in items:
                if isinstance(item, Exception):
                    raise item
                yield item
        return stream()

    async def interrupt(self):
        self.interrupted += 1

    async def answer(self, callback_id, answer):
        self.answers.append([callback_id, answer])


class Session:
    def __init__(self, turn):
        self.handle = turn

    def turn(self, turn_id):
        return self.handle


def ended(state_class, **fields):
    return agents.TurnEnded(id='end', state=state_class(id='s', **fields))


def callback(cls, **fields):
    return agents.CallbackOpened(id='cb', callback=cls(id='c1', turn_id='t1', **fields))


scenarios = {
    'raises': lambda: [[agents.TurnStarted(id='e1'), RuntimeError('boom')]],
    'ends early': lambda: [[agents.TurnStarted(id='e1'), agents.TextDelta(id='e2', entry_id='m', text='hi')]],
    'lost four times': lambda: [[agents.TurnStarted(id='e1'), ObservationLost()], [ObservationLost()], [ObservationLost()], [ObservationLost()]],
    'lost twice, then ends': lambda: [[agents.TurnStarted(id='e1'), ObservationLost()], [ObservationLost()],
                                      [ended(agents.Completed, text='done', stop_reason=None)]],
    'unknown callback': lambda: [[callback(kind('UnknownOpenCallback'), kind='telepathy'),
                                  ended(agents.Interrupted, text='', cause='interrupted')]],
    'sign in': lambda: [[callback(agents.OpenSignIn, requests=[types.SimpleNamespace(id='github'), types.SimpleNamespace(id='notion')]),
                         ended(agents.Completed, text='ok', stop_reason=None)]],
}

results = {}
for name, make in scenarios.items():
    lines.clear()
    turn = Turn(make())
    instance = bridge.Bridge(agents)
    instance.session = Session(turn)
    asyncio.run(instance.watch(turn))
    results[name] = {'lines': list(lines), 'interrupted': turn.interrupted, 'after': turn.after, 'answers': turn.answers}
bridge._PROTOCOL.write(json.dumps(results, default=str) + '\n')
bridge._PROTOCOL.flush()
