"""Unit tests for the pure parts of the nRF52840 BLE environment: the
virtual-time loop, H4 pacing, and the peer loader and runtime (embedgym_ble). No
Renode or Bumble involved; the lockstep with Renode is covered by the live
probe (EmbedGym's selftests/probes/nrf52840_zephyr/ble_probe.py).
"""
import asyncio
import gc
import itertools
import logging
import os
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

# The worker imports its siblings as top-level modules.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app' / 'services'))
from nrf52_ble import (  # noqa: E402
    H4_FRAME_NS, RADIO_BASE0, RADIO_BASE1, RADIO_PCNF0, RADIO_PCNF1, RADIO_PREFIX0, RADIO_PREFIX1,
    RADIO_RXADDRESSES, RADIO_SHORTS, RADIO_SHORTS_READY_START, RADIO_STATE, RADIO_STATE_RXIDLE, RADIO_TASKS_RXEN,
    RADIO_TASKS_START, H4Pacer, RadioMedium, VirtualLoop, controller_assert, frame_fits, rx_addresses,
)
from embedgym_ble.runtime import PeerError, PeerRuntime, peer_path  # noqa: E402

MS = 1_000_000
PEER_REL = 'tasks/demo/nrf52840_zephyr/peer.py'
DEVICE = object()
ADVERTISING_ADDRESS = bytes.fromhex('d6be898e')  # 0x8E89BED6, least significant byte first on air
RADIO_STATE_TX = 11
HOLD_NS = 10_000
# Zephyr's BLE packet layout: S0 1 byte, LENGTH 8 bits, no S1; BALEN 3, MAXLEN 255.
BLE_PCNF0 = 1 << 8 | 8
BLE_PCNF1 = 3 << 16 | 255


def write_peer(root: Path, body: str, rel: str = PEER_REL) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('from embedgym_ble import BlePeer, action, check\n' + textwrap.dedent(body))
    return path


def load(root: Path, body: str, clock_ns=lambda: 0):
    loop = VirtualLoop()
    runtime = PeerRuntime(loop, clock_ns)
    path = write_peer(root, body)
    schema = {}
    loop.run(0, lambda: schema.update(runtime.load(path, DEVICE)))
    return loop, runtime, schema


class FakeClock:
    """A pacer's schedule(delay_ns, fn), fired as the test advances time."""

    def __init__(self) -> None:
        self.now = 0
        self.pending = []  # (due_ns, seq, fn)
        self.seq = itertools.count()

    def schedule(self, delay_ns: int, fn) -> None:
        assert delay_ns > 0
        self.pending.append((self.now + delay_ns, next(self.seq), fn))

    def advance_to(self, t_ns: int) -> None:
        while True:
            due = sorted((p for p in self.pending if p[0] <= t_ns), key=lambda p: p[:2])
            if not due:
                break
            self.pending.remove(due[0])
            self.now = due[0][0]
            due[0][2]()
        self.now = t_ns


# ---------------------------------------------------------------- VirtualLoop

def test_loop_runs_at_the_virtual_time_it_is_given():
    loop = VirtualLoop()
    seen = []
    loop.run(1234, lambda: seen.append((loop.time(), asyncio.get_running_loop() is loop)))
    assert seen == [(1234 / 1e9, True)]
    with pytest.raises(RuntimeError):
        asyncio.get_running_loop()


def test_sleep_wakes_at_its_virtual_deadline():
    loop = VirtualLoop()
    woke = []

    async def sleeper():
        await asyncio.sleep(0.5)
        woke.append(loop.time())

    loop.run(0, lambda: loop.create_task(sleeper()))
    assert loop.next_deadline_ns() == 500 * MS
    loop.run(500 * MS - 1)
    assert woke == []
    loop.run(500 * MS)
    assert woke == [0.5]
    assert loop.next_deadline_ns() is None


def test_timers_fire_in_deadline_order_and_cancelled_ones_are_not_armed():
    loop = VirtualLoop()
    fired = []
    handles = {}

    def schedule():
        handles['a'] = loop.call_at(0.003, fired.append, 'a')
        handles['b'] = loop.call_at(0.001, fired.append, 'b')
        handles['c'] = loop.call_at(0.002, fired.append, 'c')

    loop.run(0, schedule)
    handles['b'].cancel()
    assert loop.next_deadline_ns() == 2 * MS
    loop.run(10 * MS)
    assert fired == ['c', 'a']


def test_one_run_drains_what_it_makes_ready():
    loop = VirtualLoop()
    future = {}
    got = []

    async def waiter():
        got.append(await future['f'])
        await asyncio.sleep(0)
        got.append('after')

    def start():
        future['f'] = loop.create_future()
        loop.create_task(waiter())

    loop.run(0, start)
    assert got == []
    loop.run(5, lambda: future['f'].set_result('x'))
    assert got == ['x', 'after']


def test_run_refuses_reentry_and_time_going_back():
    loop = VirtualLoop()
    with pytest.raises(RuntimeError):
        loop.run(10, lambda: loop.run(10))
    loop.run(20)
    with pytest.raises(RuntimeError):
        loop.run(19)


def test_a_busy_wait_is_reported_once_and_stops_the_loop():
    loop = VirtualLoop()
    contexts = []
    loop.set_exception_handler(lambda _, context: contexts.append(context))
    ran = []

    async def spin():
        while True:
            await asyncio.sleep(0)

    def start():
        loop.create_task(spin())
        loop.call_later(0.001, ran.append, 'timer')

    loop.run(0, start)
    assert len(contexts) == 1 and 'without virtual time passing' in contexts[0]['message']
    assert loop.next_deadline_ns() is None
    loop.run(2 * MS, lambda: ran.append('fn'))
    assert ran == [] and len(contexts) == 1


def test_a_long_but_finite_drain_is_no_error():
    loop = VirtualLoop()
    contexts = []
    loop.set_exception_handler(lambda _, context: contexts.append(context))
    done = []

    async def yields():
        for _ in range(1000):
            await asyncio.sleep(0)
        done.append(True)

    loop.run(0, lambda: loop.create_task(yields()))
    assert done == [True] and contexts == []


def test_a_failing_callback_reaches_the_exception_handler():
    loop = VirtualLoop()
    contexts = []
    loop.set_exception_handler(lambda _, context: contexts.append(context))

    def boom():
        raise KeyError('k')

    loop.run(0, lambda: loop.call_soon(boom))
    assert [type(c['exception']) for c in contexts] == [KeyError]


# ------------------------------------------------------------------- H4Pacer

class FakeController:
    """A UARTE receiver that starts again `rearm_ns` after each byte it takes."""

    def __init__(self, clock: FakeClock, rearm_ns) -> None:
        self.clock = clock
        self.rearm_ns = rearm_ns
        self.received = []
        self.pacer = H4Pacer(clock.schedule, self.take)
        self.pacer.on_rx_started()

    def take(self, b: int) -> None:
        self.received.append((self.clock.now, b))
        if self.rearm_ns is not None:
            self.clock.schedule(self.rearm_ns, self.pacer.on_rx_started)


def test_pacer_writes_one_byte_per_frame_in_order():
    clock = FakeClock()
    controller = FakeController(clock, rearm_ns=H4_FRAME_NS // 2)
    controller.pacer.send(b'\x01\x03\x0c\x00')
    clock.advance_to(10 * H4_FRAME_NS)
    assert controller.received == [((i + 1) * H4_FRAME_NS, b) for i, b in enumerate(b'\x01\x03\x0c\x00')]


def test_pacer_holds_each_byte_until_the_receiver_starts_again():
    clock = FakeClock()
    controller = FakeController(clock, rearm_ns=None)
    controller.pacer.send(b'\xaa\xbb\xcc')
    clock.advance_to(5 * H4_FRAME_NS)
    assert controller.received == [(H4_FRAME_NS, 0xAA)]
    controller.pacer.on_rx_started()
    controller.pacer.on_rx_started()
    clock.advance_to(8 * H4_FRAME_NS)
    assert controller.received == [(H4_FRAME_NS, 0xAA), (6 * H4_FRAME_NS, 0xBB)]


def test_pacer_send_while_busy_keeps_one_frame_scheduled():
    clock = FakeClock()
    controller = FakeController(clock, rearm_ns=H4_FRAME_NS // 2)
    controller.pacer.send(b'\x01')
    controller.pacer.send(b'\x02\x03')
    assert len(clock.pending) == 1
    clock.advance_to(10 * H4_FRAME_NS)
    assert controller.received == [(H4_FRAME_NS, 1), (2 * H4_FRAME_NS, 2), (3 * H4_FRAME_NS, 3)]
    controller.pacer.send(b'\x04')
    clock.advance_to(12 * H4_FRAME_NS)
    assert controller.received[-1] == (11 * H4_FRAME_NS, 4)


# --------------------------------------------------------------- RadioMedium

class FakeRadio:
    """The registers RadioMedium reads, set as Zephyr's controller sets them
    to advertise: BALEN 3, logical address 0 the advertising access address."""

    def __init__(self, channel: int = 37, state: int = RADIO_STATE_RXIDLE) -> None:
        self.Channel = channel
        self.registers = {
            RADIO_STATE: state, RADIO_SHORTS: 0, RADIO_PCNF0: BLE_PCNF0, RADIO_PCNF1: BLE_PCNF1,
            RADIO_RXADDRESSES: 1, RADIO_BASE0: 0x89BED600, RADIO_BASE1: 0, RADIO_PREFIX0: 0x8E, RADIO_PREFIX1: 0,
        }
        self.received = []

    def ReadDoubleWord(self, offset: int) -> int:
        return self.registers[offset]


def medium_with(*radios):
    clock = {'ns': 0}
    medium = RadioMedium(HOLD_NS, lambda radio, frame, sender: radio.received.append((frame, sender)))
    for radio in radios:
        medium.add(radio, lambda: clock['ns'])
    return medium, clock


def frame_to(address: bytes) -> bytes:
    return address + b'\x00\x06payload'


def test_rx_addresses_are_the_bytes_a_frame_starts_with():
    radio = FakeRadio()
    assert rx_addresses(radio.ReadDoubleWord) == (ADVERTISING_ADDRESS,)
    radio.registers.update({RADIO_RXADDRESSES: 0b10, RADIO_BASE1: 0x12345678, RADIO_PREFIX0: 0xAB8E})
    assert rx_addresses(radio.ReadDoubleWord) == (bytes([0x56, 0x34, 0x12, 0xAB]),)


def test_a_frame_fits_the_receivers_header_and_maxlen():
    radio = FakeRadio()
    read = radio.ReadDoubleWord
    header = ADVERTISING_ADDRESS + b'\x00'
    assert frame_fits(header + bytes([6]) + bytes(6), read)
    assert frame_fits(header + bytes([6]) + bytes(6 + 30), read)  # padding after the payload
    assert not frame_fits(header + bytes([7]) + bytes(6), read)   # LENGTH says more than it carries
    assert not frame_fits(ADVERTISING_ADDRESS + b'\x00', read)    # no LENGTH byte
    radio.registers[RADIO_PCNF1] = 3 << 16 | 6
    assert frame_fits(header + bytes([7]) + bytes(6), read)       # the receiver takes at most MAXLEN
    radio.registers[RADIO_PCNF0] = BLE_PCNF0 | 1 << 20            # S1INCL: one more header byte in RAM
    assert not frame_fits(header + bytes([0]), read)
    assert frame_fits(header + bytes([0]) + bytes(1), read)


def test_a_frame_shorter_than_its_length_byte_is_dropped():
    sender, listener, busy = FakeRadio(), FakeRadio(), FakeRadio(state=RADIO_STATE_TX)
    medium, _ = medium_with(sender, listener, busy)
    medium.on_sent(sender, ADVERTISING_ADDRESS + b'\x00\x20' + bytes(6))
    busy.registers[RADIO_STATE] = RADIO_STATE_RXIDLE
    medium.on_task(busy, RADIO_TASKS_START, 1)
    assert listener.received == [] and busy.received == []


def test_a_controller_assert_event_names_its_file_and_line():
    assert controller_assert(bytes([0xAA]) + b'lll.c\x00' + (0x37E).to_bytes(4, 'little')) == ('lll.c', 894)
    assert controller_assert(bytes([0x01, 0x02])) is None
    assert controller_assert(b'') is None


def test_a_listening_radio_gets_frames_on_its_channel_to_its_address_at_once():
    sender, listener, elsewhere = FakeRadio(), FakeRadio(), FakeRadio(channel=38)
    medium, _ = medium_with(sender, listener, elsewhere)
    medium.on_sent(sender, frame_to(ADVERTISING_ADDRESS))
    medium.on_sent(sender, frame_to(bytes.fromhex('11223344')))
    assert listener.received == [(frame_to(ADVERTISING_ADDRESS), sender)]
    assert elsewhere.received == [] and sender.received == []


def test_a_busy_radio_gets_a_held_frame_at_an_rx_start_within_the_hold():
    sender, busy = FakeRadio(), FakeRadio(state=RADIO_STATE_TX)
    medium, clock = medium_with(sender, busy)
    medium.on_sent(sender, frame_to(ADVERTISING_ADDRESS))
    assert busy.received == []
    clock['ns'] = HOLD_NS
    medium.on_task(busy, RADIO_TASKS_RXEN, 1)  # no READY_START: RXEN alone receives nothing
    assert busy.received == []
    busy.registers[RADIO_SHORTS] = RADIO_SHORTS_READY_START
    medium.on_task(busy, RADIO_TASKS_RXEN, 1)
    assert busy.received == [(frame_to(ADVERTISING_ADDRESS), sender)]


def test_a_held_frame_older_than_the_hold_is_lost():
    sender, busy = FakeRadio(), FakeRadio(state=RADIO_STATE_TX)
    medium, clock = medium_with(sender, busy)
    medium.on_sent(sender, frame_to(ADVERTISING_ADDRESS))
    clock['ns'] = HOLD_NS + 1
    busy.registers[RADIO_STATE] = RADIO_STATE_RXIDLE
    medium.on_task(busy, RADIO_TASKS_START, 1)
    assert busy.received == []


def test_an_rx_start_takes_the_oldest_receivable_frame_and_keeps_the_rest():
    sender, busy = FakeRadio(), FakeRadio(state=RADIO_STATE_TX)
    medium, clock = medium_with(sender, busy)
    first, second = frame_to(ADVERTISING_ADDRESS) + b'1', frame_to(ADVERTISING_ADDRESS) + b'2'
    medium.on_sent(sender, frame_to(bytes.fromhex('11223344')))
    medium.on_sent(sender, first)
    medium.on_sent(sender, second)
    busy.registers[RADIO_STATE] = RADIO_STATE_RXIDLE
    medium.on_task(busy, RADIO_TASKS_START, 1)
    medium.on_task(busy, RADIO_TASKS_START, 1)
    assert [frame for frame, _ in busy.received] == [first, second]
    busy.registers[RADIO_STATE] = RADIO_STATE_TX
    medium.on_sent(sender, first)
    busy.Channel = 38
    busy.registers[RADIO_STATE] = RADIO_STATE_RXIDLE
    medium.on_task(busy, RADIO_TASKS_START, 1)
    assert len(busy.received) == 2


# ------------------------------------------------------------- peer loading

def test_peer_path_accepts_a_peer_py_under_tasks_or_selftests(tmp_path):
    for rel in (PEER_REL, 'selftests/ble/adv/nrf52840_zephyr/peer.py'):
        write_peer(tmp_path, '', rel)
        assert peer_path(tmp_path, rel) == (tmp_path / rel).resolve()


def test_peer_path_rejects_paths_outside_the_peer_dirs(tmp_path):
    write_peer(tmp_path, '', 'docker/peer.py')
    write_peer(tmp_path, '', 'tasks/demo/other.py')
    write_peer(tmp_path, '', PEER_REL)
    for rel in ('docker/peer.py', 'tasks/demo/other.py', 'peer.py', 'tasks/../docker/peer.py',
                'tasks/demo/../../docker/peer.py', str(tmp_path / PEER_REL)):
        with pytest.raises(ValueError):
            peer_path(tmp_path, rel)


def test_peer_path_rejects_a_symlink_out_of_the_peer_dirs(tmp_path):
    target = write_peer(tmp_path, '', 'docker/x/peer.py')
    link = tmp_path / PEER_REL
    link.parent.mkdir(parents=True)
    link.symlink_to(target)
    with pytest.raises(ValueError):
        peer_path(tmp_path, PEER_REL)


def test_peer_path_requires_the_file(tmp_path):
    with pytest.raises(FileNotFoundError):
        peer_path(tmp_path, PEER_REL)


def test_load_reports_actions_and_props(tmp_path):
    _, runtime, schema = load(tmp_path, '''
        class Phone(BlePeer):
            def setup(self):
                self.count = 0
                self.seen_device = self.device

            def state(self):
                return {'count': self.count, 'name': 'x'}

            @action
            def poke(self):
                self.count += 1

            @action
            def connect(self):
                pass

            @check
            def linked(self):
                return False
    ''')
    assert schema == {'actions': ['connect', 'poke'], 'props': ['count', 'linked', 'name']}
    assert runtime.peer.seen_device is DEVICE


LOAD_ERRORS = [
    ('', 'exactly one BlePeer subclass, found 0'),
    ('''
        class A(BlePeer):
            pass

        class B(BlePeer):
            pass
     ''', 'found 2'),
    ('''
        class A(BlePeer):
            @action
            async def go(self):
                pass
     ''', '@action go must be a plain (sync) method'),
    ('''
        class A(BlePeer):
            @action
            def go(self, speed):
                pass
     ''', '@action go must take no arguments'),
    ('''
        class A(BlePeer):
            @check
            async def ready(self):
                return True
     ''', '@check ready must be a plain (sync) method'),
    ('''
        class A(BlePeer):
            async def setup(self):
                pass
     ''', 'setup() must be a plain (sync) method'),
    ('''
        class A(BlePeer):
            def start(self):
                pass
     ''', 'start() must be an async def'),
    ('''
        class A(BlePeer):
            def state(self):
                return {'ready': True}

            @check
            def ready(self):
                return True
     ''', "state() keys collide with @check names: ['ready']"),
    ('''
        class A(BlePeer):
            def state(self):
                return {'rssi': float('nan')}
     ''', 'rssi: value must be a finite number, bool or str'),
    ('''
        class A(BlePeer):
            def state(self):
                return {'seen': []}
     ''', 'seen: value must be a finite number, bool or str'),
    ('''
        class A(BlePeer):
            def setup(self):
                raise OSError('no radio')
     ''', 'OSError: no radio'),
    ('''
        import asyncio

        class A(BlePeer):
            def setup(self):
                raise asyncio.CancelledError()
     ''', 'CancelledError'),
]


def test_load_rejects_malformed_peers(tmp_path):
    for i, (body, message) in enumerate(LOAD_ERRORS):
        with pytest.raises(PeerError) as exc:
            load(tmp_path / str(i), body)
        assert message in str(exc.value), (body, str(exc.value))


def test_each_load_gets_a_fresh_module(tmp_path):
    body = '''
        LOADS = []

        class Phone(BlePeer):
            def setup(self):
                LOADS.append(1)

            @check
            def loads(self):
                return len(LOADS)
    '''
    _, first, _ = load(tmp_path, body)
    _, second, _ = load(tmp_path, body)
    assert type(first.peer) is not type(second.peer)
    assert first.values() == second.values() == {'loads': 1}


# ------------------------------------------------------------- peer runtime

def test_values_come_in_key_order(tmp_path):
    _, runtime, _ = load(tmp_path, '''
        class Phone(BlePeer):
            def state(self):
                return {'zulu': 1, 'alpha': 2}

            @check
            def mike(self):
                return 3
    ''')
    assert list(runtime.values()) == ['alpha', 'mike', 'zulu']


STATE_AND_ERROR_CHILD = '''
import json
import sys
from pathlib import Path

from nrf52_ble import VirtualLoop
from embedgym_ble.runtime import PeerRuntime

loop = VirtualLoop()
runtime = PeerRuntime(loop, lambda: 0)
loop.run(0, lambda: runtime.load(Path(sys.argv[1]), None))
loop.run(1, lambda: runtime.call('go'))
print(json.dumps(runtime.values()))
print(runtime.errors)
'''


def test_state_order_and_error_text_are_the_same_in_every_process(tmp_path):
    path = write_peer(tmp_path, '''
        class Phone(BlePeer):
            def state(self):
                return {name: len(name) for name in {'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'}}

            @action
            def go(self):
                return self.later()

            async def later(self):
                pass
    ''')
    outputs = []
    for seed in ('1', '2'):
        env = {**os.environ, 'PYTHONHASHSEED': seed, 'PYTHONPATH': os.pathsep.join(sys.path)}
        outputs.append(subprocess.run([sys.executable, '-c', STATE_AND_ERROR_CHILD, str(path)], env=env,
                                      capture_output=True, text=True, check=True).stdout)
    assert outputs[0] == outputs[1]
    assert outputs[0].startswith('{"alpha": 5, "bravo": 5, "charlie": 7')
    assert 'returned a coroutine Phone.later' in outputs[0] and '0x' not in outputs[0]


def test_values_merge_state_and_checks_and_hold_the_keys(tmp_path):
    loop, runtime, _ = load(tmp_path, '''
        class Phone(BlePeer):
            def setup(self):
                self.extra = False

            def state(self):
                return {'a': 1, 'b': 2} if self.extra else {'a': 1}

            @check
            def c(self):
                return 'ok'

            @action
            def grow(self):
                self.extra = True
    ''')
    assert runtime.values() == {'a': 1, 'c': 'ok'}
    loop.run(1, lambda: runtime.call('grow'))
    assert runtime.values() == {}
    with pytest.raises(PeerError) as exc:
        runtime.require_healthy()
    assert 'keys changed' in str(exc.value)


def test_an_action_sees_the_board_clock(tmp_path):
    clock = {'ns': 0}
    loop, runtime, _ = load(tmp_path, '''
        class Phone(BlePeer):
            def setup(self):
                self.t = -1.0

            def state(self):
                return {'t': self.t}

            @action
            def stamp(self):
                self.t = self.now_ms()
    ''', lambda: clock['ns'])
    clock['ns'] = 1_500_000
    loop.run(1_500_000, lambda: runtime.call('stamp'))
    assert runtime.values() == {'t': 1.5}


def test_an_action_error_is_sticky(tmp_path):
    loop, runtime, _ = load(tmp_path, '''
        class Phone(BlePeer):
            @action
            def fail(self):
                raise ValueError('nope')

            @action
            def fine(self):
                pass
    ''')
    loop.run(1, lambda: runtime.call('fine'))
    runtime.require_healthy()
    loop.run(2, lambda: runtime.call('fail'))
    for _ in range(2):
        with pytest.raises(PeerError) as exc:
            runtime.require_healthy()
        assert 'action fail' in str(exc.value) and 'ValueError: nope' in str(exc.value)


def test_a_cancelled_error_from_an_action_or_a_check_is_a_peer_error(tmp_path):
    loop, runtime, _ = load(tmp_path, '''
        import asyncio

        class Phone(BlePeer):
            @action
            def read_cancelled(self):
                future = asyncio.get_running_loop().create_future()
                future.cancel()
                future.result()

            @check
            def stale(self):
                raise asyncio.CancelledError()
    ''')
    loop.run(1, lambda: runtime.call('read_cancelled'))
    with pytest.raises(PeerError) as exc:
        runtime.require_healthy()
    assert 'action read_cancelled' in str(exc.value) and 'CancelledError' in str(exc.value)
    assert runtime.values() == {}
    assert runtime.errors[-1].startswith('state: ') and 'CancelledError' in runtime.errors[-1]


def test_an_unknown_action_is_refused_without_an_error(tmp_path):
    _, runtime, _ = load(tmp_path, '''
        class Phone(BlePeer):
            pass
    ''')
    with pytest.raises(PeerError) as exc:
        runtime.require_action('nope')
    assert "unknown action 'nope'" in str(exc.value)
    runtime.require_healthy()


def test_an_action_returning_a_coroutine_is_an_error(tmp_path):
    loop, runtime, _ = load(tmp_path, '''
        class Phone(BlePeer):
            @action
            def go(self):
                return self.later()

            async def later(self):
                pass
    ''')
    loop.run(1, lambda: runtime.call('go'))
    with pytest.raises(PeerError) as exc:
        runtime.require_healthy()
    assert 'returned a coroutine Phone.later; an action returns nothing' in str(exc.value)


def test_a_spawned_task_failure_is_recorded_when_it_happens(tmp_path):
    loop, runtime, _ = load(tmp_path, '''
        import asyncio

        class Phone(BlePeer):
            @action
            def later(self):
                self.spawn(self.fail_later())

            async def fail_later(self):
                await asyncio.sleep(0.010)
                raise RuntimeError('late')
    ''')
    loop.run(0, lambda: runtime.call('later'))
    loop.run(10 * MS - 1)
    runtime.require_healthy()
    loop.run(10 * MS)
    with pytest.raises(PeerError) as exc:
        runtime.require_healthy()
    assert 'task Phone.fail_later' in str(exc.value) and 'RuntimeError: late' in str(exc.value)


def test_a_pending_spawned_task_outlives_garbage_collection(tmp_path):
    loop, runtime, _ = load(tmp_path, '''
        import asyncio

        class Phone(BlePeer):
            @action
            def wait(self):
                self.spawn(self.wait_forever())

            async def wait_forever(self):
                await asyncio.get_running_loop().create_future()
    ''')
    loop.run(1, lambda: runtime.call('wait'))
    gc.collect()
    runtime.require_healthy()


def test_a_busy_waiting_peer_is_a_sticky_error_and_the_loop_returns(tmp_path):
    loop, runtime, _ = load(tmp_path, '''
        import asyncio

        class Phone(BlePeer):
            @action
            def spin(self):
                self.spawn(self.forever())

            async def forever(self):
                while True:
                    await asyncio.sleep(0)
    ''')
    loop.run(1, lambda: runtime.call('spin'))
    with pytest.raises(PeerError) as exc:
        runtime.require_healthy()
    assert 'without virtual time passing' in str(exc.value)
    loop.run(2)
    assert len(runtime.errors) == 1


def test_a_cancelled_task_is_no_error(tmp_path):
    loop, runtime, _ = load(tmp_path, '''
        import asyncio

        class Phone(BlePeer):
            @action
            def scan(self):
                self.task = self.spawn(asyncio.sleep(10))

            @action
            def stop(self):
                self.task.cancel()
    ''')
    loop.run(0, lambda: runtime.call('scan'))
    loop.run(1, lambda: runtime.call('stop'))
    runtime.require_healthy()


def test_a_failing_loop_callback_is_recorded():
    loop = VirtualLoop()
    runtime = PeerRuntime(loop, lambda: 0)

    def boom(_):
        raise KeyError('k')

    loop.run(0, lambda: loop.call_soon(boom, object()))
    with pytest.raises(PeerError) as exc:
        runtime.require_healthy()
    text = str(exc.value)
    assert 'loop: callback test_a_failing_loop_callback_is_recorded.<locals>.boom' in text and 'KeyError' in text
    assert '0x' not in text


def test_error_records_from_a_watched_logger_are_recorded():
    runtime = PeerRuntime(VirtualLoop(), lambda: 0)
    logger = logging.getLogger('test_nrf52_ble.bumble')
    logger.propagate = False
    runtime.watch(logger)
    logger.warning('just a warning')
    runtime.require_healthy()
    logger.error('controller lost')
    with pytest.raises(PeerError) as exc:
        runtime.require_healthy()
    assert 'log test_nrf52_ble.bumble: controller lost' in str(exc.value)
