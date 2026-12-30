"""The pipes between the backend and an emulator worker subprocess.

One event loop serves every session. A worker reads its stdin only between
emulation steps, which can last minutes or never end, so the loop never writes
to it directly; and a worker can emit events faster than its client takes
them, so its stdout reader hands the loop only a bounded number at a time.
"""
import asyncio
import queue
import threading

MAX_PENDING_BYTES = 64 << 20
EVENTS_IN_FLIGHT = 256


class WorkerStdinFull(Exception):
    """The worker has stopped reading while its client keeps sending."""


class WorkerStdin:
    """Lines for a worker's stdin queue in memory, up to MAX_PENDING_BYTES, and
    a daemon thread writes them in order. The thread ends at `close` or when
    the worker exits; the worker's stdout reader reports an exit."""

    def __init__(self, pipe, name: str) -> None:
        self._pipe = pipe
        self._lines: queue.SimpleQueue = queue.SimpleQueue()
        self._lock = threading.Lock()
        self._pending = 0
        self._closed = False
        threading.Thread(target=self._run, daemon=True, name=name).start()

    def write(self, line: bytes) -> None:
        with self._lock:
            if self._closed:
                raise RuntimeError('write to a worker stdin after close')
            if self._pending + len(line) > MAX_PENDING_BYTES:
                raise WorkerStdinFull(f'{self._pending} bytes of commands are waiting for a worker '
                                      'that has stopped reading them')
            self._pending += len(line)
        self._lines.put(line)

    def close(self, last: bytes) -> None:
        """Queue `last` (the worker's stop command) past the limit, then end
        the thread once everything before it is written."""
        with self._lock:
            self._closed = True
            self._pending += len(last)
        self._lines.put(last)
        self._lines.put(None)

    def _run(self) -> None:
        try:
            while (line := self._lines.get()) is not None:
                self._pipe.write(line)
                self._pipe.flush()
                with self._lock:
                    self._pending -= len(line)
            self._pipe.close()
        except BrokenPipeError:
            pass  # the worker exited


class WorkerEvents:
    """A worker's events, handed from its stdout reader thread to `callback` on
    the event loop. At most EVENTS_IN_FLIGHT are undelivered at once; past that
    `dispatch` waits, the stdout pipe fills and the worker pauses on its next
    event until its client catches up."""

    def __init__(self, loop: asyncio.AbstractEventLoop, callback) -> None:
        self._loop = loop
        self._callback = callback
        self._slots = threading.Semaphore(EVENTS_IN_FLIGHT)

    def dispatch(self, etype: str, data: dict) -> None:
        """From the reader thread only: the loop thread would wait on itself."""
        self._slots.acquire()
        asyncio.run_coroutine_threadsafe(self._deliver(etype, data), self._loop)

    async def _deliver(self, etype: str, data: dict) -> None:
        try:
            await self._callback(etype, data)
        finally:
            self._slots.release()
