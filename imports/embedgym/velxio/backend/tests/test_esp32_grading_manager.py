"""EspLibManager grading-mode plumbing, tested against a fake worker
subprocess: the grading flag and watched pins must reach the worker's config
line, run_to/sync/watch_pins must be forwarded as stdin commands, and
uart_tx_t events must be dispatched verbatim while still feeding the normal
serial_output line buffer.
"""
from __future__ import annotations

import asyncio
import json
import textwrap

import pytest

import app.services.esp32_lib_manager as mgr_mod
from app.services.esp32_lib_manager import EspLibManager

FAKE_WORKER = textwrap.dedent("""
    import sys, json
    cfg = json.loads(sys.stdin.readline())
    out = lambda o: (sys.stdout.write(json.dumps(o) + '\\n'), sys.stdout.flush())
    out({'type': 'config_echo', 'grading': cfg.get('grading', False),
         'watched_pins': cfg['watched_pins']})
    out({'type': 'system', 'event': 'booted'})
    for b, t in ((104, 1000), (105, 2000), (10, 3000)):   # 'h', 'i', '\\n'
        out({'type': 'uart_tx_t', 'uart': 0, 'byte': b, 't_ns': t})
    for line in sys.stdin:
        cmd = json.loads(line)
        out({'type': 'cmd_echo', 'cmd': cmd})
        if cmd.get('cmd') == 'stop':
            break
""")


@pytest.fixture
def fake_worker(tmp_path, monkeypatch):
    script = tmp_path / 'fake_worker.py'
    script.write_text(FAKE_WORKER)
    monkeypatch.setattr(mgr_mod, '_WORKER_SCRIPT', script)
    monkeypatch.setattr(mgr_mod, 'lib_xtensa_path', lambda: '/fake/lib.so')
    monkeypatch.setattr(mgr_mod, 'lib_riscv_path', lambda: '/fake/lib32.so')
    return script


async def wait_for(events: list, type_: str, timeout: float = 5.0) -> dict:
    deadline = asyncio.get_event_loop().time() + timeout
    while asyncio.get_event_loop().time() < deadline:
        for etype, data in events:
            if etype == type_:
                return data
        await asyncio.sleep(0.02)
    raise TimeoutError(f'no {type_} event; got {[e for e, _ in events]}')


def run_session(grading: bool):
    async def session():
        manager = EspLibManager()
        events: list = []

        async def callback(etype: str, data: dict) -> None:
            events.append((etype, data))

        await manager.start_instance('t-client', 'esp32-s3', callback,
                                     firmware_b64='QUJD', watched_pins=[4, 10],
                                     grading=grading)
        echoed = await wait_for(events, 'config_echo')
        await wait_for(events, 'system')

        if grading:
            await wait_for(events, 'uart_tx_t')
            manager.run_to('t-client', 123_000_000)
            manager.sync('t-client', 42)
            manager.watch_pins('t-client', [10])
            cmds = []
            deadline = asyncio.get_event_loop().time() + 5.0
            while len(cmds) < 3 and asyncio.get_event_loop().time() < deadline:
                cmds = [d['cmd'] for e, d in events if e == 'cmd_echo']
                await asyncio.sleep(0.02)
        else:
            cmds = []

        # serial_output only flushes on newline; the fake worker sent 'hi\n'.
        serial = await wait_for(events, 'serial_output')
        await manager.stop_instance('t-client')
        return echoed, events, cmds, serial

    return asyncio.run(session())


def test_grading_flag_reaches_worker_config(fake_worker) -> None:
    echoed, _, _, _ = run_session(grading=True)
    assert echoed == {'grading': True, 'watched_pins': [4, 10]}


def test_non_grading_config_has_no_flag(fake_worker) -> None:
    echoed, _, _, _ = run_session(grading=False)
    assert echoed == {'grading': False, 'watched_pins': [4, 10]}


def test_run_to_sync_and_watch_pins_forwarded_in_order(fake_worker) -> None:
    _, _, cmds, _ = run_session(grading=True)
    assert cmds[:3] == [
        {'cmd': 'run_to', 't_ns': 123_000_000},
        {'cmd': 'sync', 'id': 42},
        {'cmd': 'watch_pins', 'pins': [10]},
    ]


def test_watch_pins_after_reload_reaches_new_worker(fake_worker) -> None:
    async def session():
        manager = EspLibManager()
        events: list = []

        async def callback(etype: str, data: dict) -> None:
            events.append((etype, data))

        await manager.start_instance('t-client', 'esp32-s3', callback,
                                     firmware_b64='QUJD', watched_pins=[4],
                                     grading=True)
        await wait_for(events, 'config_echo')
        events.clear()
        await manager.load_firmware('t-client', 'REVG')
        manager.watch_pins('t-client', [4, 10])
        seen: list = []
        deadline = asyncio.get_event_loop().time() + 5.0
        while len(seen) < 2 and asyncio.get_event_loop().time() < deadline:
            seen = [(e, d) for e, d in events if e == 'config_echo'
                    or (e == 'cmd_echo' and d['cmd']['cmd'] == 'watch_pins')]
            await asyncio.sleep(0.02)
        await manager.stop_instance('t-client')
        return seen

    assert asyncio.run(session()) == [
        ('config_echo', {'grading': True, 'watched_pins': [4]}),
        ('cmd_echo', {'cmd': {'cmd': 'watch_pins', 'pins': [4, 10]}}),
    ]


def test_uart_tx_t_dispatched_verbatim_and_buffered(fake_worker) -> None:
    _, events, _, serial = run_session(grading=True)
    stamped = [d for e, d in events if e == 'uart_tx_t']
    assert stamped == [
        {'uart': 0, 'byte': 104, 't_ns': 1000},
        {'uart': 0, 'byte': 105, 't_ns': 2000},
        {'uart': 0, 'byte': 10, 't_ns': 3000},
    ]
    assert serial['uart'] == 0
    assert 'hi' in serial['data']
