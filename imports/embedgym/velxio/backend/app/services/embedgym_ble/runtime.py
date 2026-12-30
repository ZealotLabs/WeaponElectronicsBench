"""The worker's side of a peer.py: where one may live, loading it, its schema,
its actions and state reads, and the errors recorded on the peer side."""

import asyncio
import importlib.util
import inspect
import itertools
import logging
import math
import sys
import traceback
from pathlib import Path

from embedgym_ble import BlePeer

PEER_FILE = 'peer.py'
PEER_DIRS = ('tasks', 'selftests')
# What a call into peer code may raise. CancelledError is a BaseException: a
# plain call raises it by reading a cancelled task's result.
PEER_FAILURES = (Exception, asyncio.CancelledError)


class PeerError(Exception):
    """A failure on the peer side. It fails the load, or the request that
    reported it; never the worker."""


def peer_path(root: Path, relative: str) -> Path:
    """The peer.py `relative` names under the testbench root. As in esp_cloud,
    peers live only under tasks/ and selftests/."""
    rel = Path(relative)
    if rel.is_absolute() or '..' in rel.parts:
        raise ValueError(f'peer {relative!r}: must be a path relative to the testbench root, without ".."')
    if len(rel.parts) < 2 or rel.parts[0] not in PEER_DIRS or rel.name != PEER_FILE:
        raise ValueError(f'peer {relative!r}: must be a {PEER_FILE} under {" or ".join(d + "/" for d in PEER_DIRS)}')
    path = (root / rel).resolve()
    if not path.is_relative_to((root / rel.parts[0]).resolve()) or path.name != PEER_FILE:
        raise ValueError(f'peer {relative!r}: resolves to {path}, not a {PEER_FILE} under {rel.parts[0]}/')
    if not path.is_file():
        raise FileNotFoundError(f'peer {relative!r}: no file at {path}')
    return path


def _check_value(name, value) -> None:
    if not isinstance(name, str):
        raise TypeError(f'state key {name!r} must be a str')
    if isinstance(value, (bool, str)):
        return
    if isinstance(value, (int, float)) and math.isfinite(value):
        return
    raise TypeError(f'{name}: value must be a finite number, bool or str, not {value!r}')


def _is_sync(fn) -> bool:
    return not (inspect.iscoroutinefunction(fn) or inspect.isasyncgenfunction(fn)
                or inspect.isgeneratorfunction(fn))


def _format(exc: BaseException) -> str:
    return ''.join(traceback.format_exception(exc)).rstrip()


class _ErrorRecorder(logging.Handler):
    def __init__(self, runtime) -> None:
        super().__init__(logging.ERROR)
        self.runtime = runtime

    def emit(self, record) -> None:
        self.runtime.record_text(f'log {record.name}', self.format(record))


class PeerRuntime:
    """The peer side of a BLE run: the loaded peer, if any, the tasks spawned
    on the loop, and the errors anything there recorded. An error is sticky:
    every later action and state read fails with it. `now_ns` is the board's
    clock."""

    modules = itertools.count()

    def __init__(self, loop, now_ns) -> None:
        self.loop = loop
        self.now_ns = now_ns
        self.errors: list = []
        self.peer = None
        self.actions: list = []
        self.checks: list = []
        self.state_keys: frozenset = frozenset()
        # The loop holds tasks weakly: a pending task nothing else holds would
        # be collected mid-wait.
        self._tasks: set = set()
        loop.set_exception_handler(self._on_loop_exception)

    def now_ms(self) -> float:
        return self.now_ns() / 1e6

    def watch(self, logger: logging.Logger) -> None:
        """Records every ERROR record the logger handles."""
        logger.addHandler(_ErrorRecorder(self))

    def load(self, path: Path, device) -> dict:
        """Imports the peer under a fresh module name, runs setup() and returns
        the schema. Runs inside the loop."""
        module_name = f'embedgym_ble_peer_{next(PeerRuntime.modules)}'
        try:
            spec = importlib.util.spec_from_file_location(module_name, path)
            module = importlib.util.module_from_spec(spec)
            sys.modules[module_name] = module
            spec.loader.exec_module(module)
            classes = [value for value in vars(module).values()
                       if isinstance(value, type) and issubclass(value, BlePeer) and value.__module__ == module_name]
            if len(classes) != 1:
                raise TypeError(f'must define exactly one BlePeer subclass, found {len(classes)}')
            cls = classes[0]
            for name in ('setup', 'state'):
                if not _is_sync(getattr(cls, name)):
                    raise TypeError(f'{name}() must be a plain (sync) method')
            if not inspect.iscoroutinefunction(cls.start):
                raise TypeError('start() must be an async def')
            actions, checks = [], []
            for name, member in inspect.getmembers(cls, inspect.isfunction):
                kind = getattr(member, 'embedgym_kind', None)
                if kind is None:
                    continue
                if len(inspect.signature(member).parameters) != 1:
                    raise TypeError(f'@{kind} {name} must take no arguments')
                if not _is_sync(member):
                    raise TypeError(f'@{kind} {name} must be a plain (sync) method; it spawns coroutines with self.spawn')
                (actions if kind == 'action' else checks).append(name)
            peer = cls()
            peer.device = device
            peer._runtime = self
            peer.setup()
            state = peer.state()
            if not isinstance(state, dict):
                raise TypeError(f'state() must return a dict, not {type(state).__name__}')
            for key, value in state.items():
                _check_value(key, value)
            collisions = set(state) & set(checks)
            if collisions:
                raise ValueError(f'state() keys collide with @check names: {sorted(collisions)}')
        except PEER_FAILURES as exc:
            raise PeerError(f'load {path}: {_format(exc)}') from exc
        self.peer = peer
        self.actions = actions
        self.checks = checks
        self.state_keys = frozenset(state)
        return {'actions': actions, 'props': sorted(self.state_keys | set(checks))}

    def spawn(self, coro):
        task = self.loop.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._on_task_done)
        return task

    def require_healthy(self) -> None:
        if self.errors:
            raise PeerError('peer error:\n' + '\n'.join(self.errors))

    def require_action(self, name: str) -> None:
        if name not in self.actions:
            raise PeerError(f'unknown action {name!r}; actions: {self.actions}')

    def call(self, name: str) -> None:
        """Runs an action inside the loop; what goes wrong is recorded."""
        try:
            result = getattr(self.peer, name)()
        except PEER_FAILURES as exc:
            self.record(f'action {name}', exc)
            return
        if result is not None:
            # By name, not repr: a repr can carry a memory address.
            if inspect.iscoroutine(result):
                result.close()
                returned = f'coroutine {result.__qualname__}'
            else:
                returned = type(result).__name__
            self.record_text(f'action {name}', f'returned a {returned}; an action returns nothing and spawns its coroutines with self.spawn')

    def values(self) -> dict:
        """state() merged with every @check's value, read inside the loop, in
        key order (a peer's own order may follow a set's hash order); {} once
        that records an error."""
        try:
            state = self.peer.state()
            if set(state) != self.state_keys:
                raise ValueError(f'state() keys changed from {sorted(self.state_keys)} to {sorted(state)}')
            values = dict(state)
            for name in self.checks:
                values[name] = getattr(self.peer, name)()
            for key, value in values.items():
                _check_value(key, value)
        except PEER_FAILURES as exc:
            self.record('state', exc)
            return {}
        return dict(sorted(values.items()))

    def record(self, where: str, exc: BaseException) -> None:
        self.record_text(where, _format(exc))

    def record_text(self, where: str, text: str) -> None:
        message = f'{where}: {text}'
        self.errors.append(message)
        sys.stderr.write(f'[embedgym_ble] {message}\n')
        sys.stderr.flush()

    def _on_task_done(self, task) -> None:
        self._tasks.discard(task)
        if task.cancelled():
            return
        exc = task.exception()
        if exc is not None:
            self.record(f'task {task.get_coro().__qualname__}', exc)

    def _on_loop_exception(self, loop, context) -> None:
        # asyncio's message for a failed callback shows its arguments by repr,
        # which can carry memory addresses; the callback's name is stable.
        handle = context.get('handle')
        if handle is None:
            where = context['message']
        else:
            callback = handle._callback
            where = f'callback {getattr(callback, "__qualname__", type(callback).__name__)}'
        exc = context.get('exception')
        self.record_text('loop', where if exc is None else f'{where}\n{_format(exc)}')
