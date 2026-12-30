"""worker_pipes: a worker that stops reading its stdin, or emits events faster
than its client takes them, must never block or flood the event loop, and a
session that ends must still be able to kill it.
"""
from __future__ import annotations

import asyncio
import os
import textwrap
import threading
import time

import pytest

import app.services.nrf52_manager as nrf52_mod
import app.services.worker_pipes as pipes
from app.services.nrf52_manager import Nrf52Error, Nrf52Manager
from app.services.worker_pipes import WorkerEvents, WorkerStdin, WorkerStdinFull

LINE = b'{"cmd": "set_adc", "channel": 0, "millivolts": 3300}\n'

# Boots, then never reads stdin again: a run_to whose RunFor does not return.
WEDGED_WORKER = textwrap.dedent("""
    import json, sys, time
    sys.stdin.readline()
    sys.stdout.write(json.dumps({'type': 'system', 'event': 'booted'}) + '\\n')
    sys.stdout.flush()
    while True:
        time.sleep(1)
""")


def test_write_returns_while_nobody_reads(monkeypatch) -> None:
    monkeypatch.setattr(pipes, 'MAX_PENDING_BYTES', 1 << 20)
    read_fd, write_fd = os.pipe()
    stdin = WorkerStdin(os.fdopen(write_fd, 'wb'), 'test-stdin')
    t0 = time.monotonic()
    with pytest.raises(WorkerStdinFull):
        # Twice the limit: the writer thread also drains into the pipe's buffer.
        for _ in range(2 * (1 << 20) // len(LINE)):
            stdin.write(LINE)
    assert time.monotonic() - t0 < 1.0
    os.close(read_fd)  # the worker exits: the writer thread ends on EPIPE


def test_close_writes_everything_then_refuses_writes() -> None:
    read_fd, write_fd = os.pipe()
    stdin = WorkerStdin(os.fdopen(write_fd, 'wb'), 'test-stdin')
    stdin.write(LINE)
    stdin.close(b'stop\n')
    with pytest.raises(RuntimeError):
        stdin.write(LINE)
    with os.fdopen(read_fd, 'rb') as worker_end:
        assert worker_end.read() == LINE + b'stop\n'
    assert stdin._pending == 0

def test_events_wait_once_the_loop_falls_behind() -> None:
    async def session() -> tuple[int, list]:
        release = asyncio.Event()
        delivered: list = []

        async def callback(etype: str, data: dict) -> None:
            await release.wait()
            delivered.append(data['n'])

        events = WorkerEvents(asyncio.get_running_loop(), callback)
        dispatched = 0

        def reader() -> None:
            nonlocal dispatched
            for n in range(pipes.EVENTS_IN_FLIGHT + 10):
                events.dispatch('gpio_change', {'n': n})
                dispatched += 1

        thread = threading.Thread(target=reader, daemon=True)
        thread.start()
        await asyncio.sleep(0.5)
        held = dispatched
        release.set()
        await asyncio.to_thread(thread.join, 5)
        while len(delivered) < pipes.EVENTS_IN_FLIGHT + 10:
            await asyncio.sleep(0.01)
        return held, delivered

    held, delivered = asyncio.run(session())
    assert held == pipes.EVENTS_IN_FLIGHT
    assert delivered == list(range(pipes.EVENTS_IN_FLIGHT + 10))


@pytest.fixture
def wedged_worker(tmp_path, monkeypatch):
    script = tmp_path / 'wedged_worker.py'
    script.write_text(WEDGED_WORKER)
    monkeypatch.setattr(nrf52_mod, '_WORKER_SCRIPT', script)
    monkeypatch.setattr(Nrf52Manager, 'is_available', staticmethod(lambda: True))
    monkeypatch.setattr(pipes, 'MAX_PENDING_BYTES', 4 << 20)


def test_wedged_worker_neither_blocks_the_loop_nor_outlives_its_session(wedged_worker) -> None:
    async def session() -> tuple[float, float, int | None]:
        manager = Nrf52Manager()
        booted = asyncio.Event()

        async def callback(etype: str, data: dict) -> None:
            if etype == 'system' and data.get('event') == 'booted':
                booted.set()

        await manager.start_instance('c', 'nrf52840-dk', callback, 'QUJD', [], [], True, None)
        await asyncio.wait_for(booted.wait(), 10)
        process = manager.get_instance('c').process

        t0 = time.monotonic()
        with pytest.raises(Nrf52Error, match='stopped reading'):
            for _ in range((4 << 20) // 50):
                manager.set_adc('c', 0, 3300)
        flood_s = time.monotonic() - t0

        t0 = time.monotonic()
        await manager.stop_instance('c')
        return flood_s, time.monotonic() - t0, process.poll()

    flood_s, stop_s, returncode = asyncio.run(session())
    assert flood_s < 2.0
    assert stop_s < 10.0
    assert returncode is not None
