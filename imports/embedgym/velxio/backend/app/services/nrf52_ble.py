"""
nrf52_ble.py — the BLE side of nrf52_worker.py, built for a config with "ble".

The phone is a second machine ("phone": the board's repl and CPU speed)
running Zephyr's hci_uart controller ($EMBEDGYM_BLE_CONTROLLER_ELF, its FICR
DEVICEADDR and DEVICEID distinct from the board's). Its host is Bumble, in
this process, on a virtual-time asyncio loop (VirtualLoop) in lockstep with
the emulation, and a task's peer.py (embedgym_ble) drives it. The phone is
infrastructure: no part of the circuit, no events on the protocol. With more
than one machine the emulation runs them in serial, which keeps a run
byte-identical.

The phone's machine is added before the board's: under serial execution
machines run in the order they were added, and the one that runs last in a
quantum reads exact time (CYCCNT, TIMER, stamps) where one that runs first
reads the quantum's start. So the board keeps the timing it has alone.

Frames go between the two radios through RadioMedium, not Renode's BLEMedium.

H4 runs over the phone's uart0 (UARTE, 1 Mbaud). A byte the controller sends
enters the loop at its virtual time. Bytes the host sends reach the controller
one 10-bit frame apart, each only once its receiver has started again since
the previous byte (H4Pacer): Renode has no RTS/CTS.

The loop's clock is the phone's synced virtual time, and it runs only when
entered: from the phone's UART hook and scheduled actions on the emulation
thread, and from the main thread while parked (peer_call, peer_state). Its
earliest timer is armed as a ScheduleAction on the phone. Packets the host
sends inside the loop are held until it drains, then paced out.

`"peer": null` builds the phone and powers it on with no peer.py; an error on
its side is then the worker's own failure.
"""
import asyncio
import collections
import itertools
import logging
import math
import os
import selectors
import sys
from pathlib import Path

from embedgym_ble.runtime import PeerRuntime, peer_path

PHONE_MACHINE = 'phone'
# A random static address (top two bits set); Bumble's privacy stays off.
PHONE_ADDRESS = 'F0:F1:F2:F3:F4:F5'
# FICR words the phone gets its own values for: name → (address, value). The
# repl gives every machine DEVICEADDR[0] 0xAABBCCDD, the board's identity
# C0:00:AA:BB:CC:DD, and leaves DEVICEID reading 0.
PHONE_FICR = {
    'DEVICEID[0]': (0x10000060, 0x55667788),
    'DEVICEID[1]': (0x10000064, 0x99AABBCC),
    'DEVICEADDR[0]': (0x100000A4, 0x11223344),
}
H4_FRAME_NS = 10_000  # 10 bits at 1 Mbaud
UARTE_EVENTS_RXSTARTED = 0x14C
# The vendor event Zephyr's hci_uart sends from bt_ctlr_assert_handle, then
# spins: 0xAA, the source file name, NUL, the line (uint32 LE).
CONTROLLER_ASSERT_EVENT = 0xAA
# More loop iterations than this at one virtual instant is a coroutine that
# never waits for virtual time, e.g. `while not x: await asyncio.sleep(0)`.
RUN_ITERATIONS_MAX = 10_000
# RADIO registers (nRF52840 PS 6.20) RadioMedium reads.
RADIO_TASKS_RXEN, RADIO_TASKS_START = 0x004, 0x008
RADIO_SHORTS = 0x200
RADIO_SHORTS_READY_START, RADIO_SHORTS_RXREADY_START = 1 << 0, 1 << 19
RADIO_PCNF0, RADIO_PCNF1 = 0x514, 0x518
RADIO_BASE0, RADIO_BASE1, RADIO_PREFIX0, RADIO_PREFIX1 = 0x51C, 0x520, 0x524, 0x528
RADIO_RXADDRESSES = 0x530
RADIO_STATE = 0x550
RADIO_STATE_RXIDLE = 2
RADIO_LOGICAL_ADDRESSES = 8


def rx_addresses(read) -> tuple:
    """The on-air bytes of every logical address RXADDRESSES enables, as
    NRF52840_Radio heads a frame with them: the top BALEN bytes of the base,
    little-endian, then the prefix. `read(offset)` reads a radio register."""
    balen = (read(RADIO_PCNF1) >> 16) & 0x7
    enabled = read(RADIO_RXADDRESSES)
    prefixes = read(RADIO_PREFIX0) | read(RADIO_PREFIX1) << 32
    addresses = []
    for n in range(RADIO_LOGICAL_ADDRESSES):
        if enabled >> n & 1:
            base = read(RADIO_BASE0 if n == 0 else RADIO_BASE1)
            addresses.append(base.to_bytes(4, 'little')[4 - balen:] + bytes([prefixes >> 8 * n & 0xFF]))
    return tuple(addresses)


def frame_fits(frame: bytes, read) -> bool:
    """Whether NRF52840_Radio.ReceiveFrame, under the radio's PCNF0/PCNF1,
    stays inside `frame`: the header it copies to RAM, the LENGTH byte, and
    the payload LENGTH (at most MAXLEN) says follows the header on air. A
    sender's frame holds no more payload than its own MAXLEN, whatever its
    LENGTH byte says; a real receiver would fail such a frame's CRC. Bytes
    past the payload are padding. `read(offset)` reads a radio register."""
    pcnf0, pcnf1 = read(RADIO_PCNF0), read(RADIO_PCNF1)
    lflen, s0len, s1len, s1incl = pcnf0 & 0xF, (pcnf0 >> 8) & 0x1, (pcnf0 >> 16) & 0xF, (pcnf0 >> 20) & 0x1
    maxlen, balen = pcnf1 & 0xFF, (pcnf1 >> 16) & 0x7
    address = balen + 1
    header_on_air = math.ceil((8 * s0len + lflen + s1len) / 8)
    header_in_ram = s0len + math.ceil(lflen / 8) + math.ceil(s1len / 8) + (1 if s1len == 0 and s1incl else 0)
    length_at = address + s0len
    if len(frame) < address + header_in_ram or len(frame) <= length_at:
        return False
    return len(frame) >= address + header_on_air + min(frame[length_at], maxlen)


def controller_assert(data: bytes):
    """The (file, line) of a controller assert vendor event, or None for any
    other vendor event."""
    if not data or data[0] != CONTROLLER_ASSERT_EVENT:
        return None
    file, _, line = data[1:].partition(b'\x00')
    return file.decode('ascii', 'replace'), int.from_bytes(line[:4], 'little')


class RadioMedium:
    """Frames between radios, in place of Renode's BLEMedium. Its
    NRF52840_Radio takes a frame whatever its access address, and queues one
    arriving outside RXIDLE for its next RX start however old it is: a stale
    frame in that queue keeps a link one event behind until it times out.
    Here a radio receives a frame sent on its channel to an address it has
    enabled, if the frame fits its packet layout (frame_fits), at once in
    RXIDLE, or at its next RX start within `hold_ns` of the send: the frame
    is held here and handed to the radio's own queue just before the start
    takes from it. `deliver(radio, frame, sender)` is the radio's
    ReceiveFrame; `add` gives each radio its machine's clock."""

    def __init__(self, hold_ns: int, deliver) -> None:
        self._hold_ns = hold_ns
        self._deliver = deliver
        self._clocks: dict = {}  # radio → its machine's now_ns()
        self._held: dict = {}    # radio → [(sent_ns, channel, frame, sender)], oldest first

    def add(self, radio, now_ns) -> None:
        self._clocks[radio] = now_ns
        self._held[radio] = []

    def on_sent(self, sender, frame: bytes) -> None:
        sent_ns = self._clocks[sender]()
        channel = sender.Channel
        for radio, held in self._held.items():
            if radio is sender or radio.Channel != channel:
                continue
            if int(radio.ReadDoubleWord(RADIO_STATE)) == RADIO_STATE_RXIDLE:
                if self._receivable(radio, frame):
                    self._deliver(radio, frame, sender)
            else:
                held[:] = [entry for entry in held if sent_ns - entry[0] <= self._hold_ns]
                held.append((sent_ns, channel, frame, sender))

    def on_task(self, radio, offset: int, value: int) -> None:
        """Before a TASKS_RXEN or TASKS_START write lands."""
        held = self._held[radio]
        if not value & 1 or not held:
            return
        if offset == RADIO_TASKS_RXEN:
            starts_rx = bool(int(radio.ReadDoubleWord(RADIO_SHORTS)) & (RADIO_SHORTS_READY_START | RADIO_SHORTS_RXREADY_START))
        elif offset == RADIO_TASKS_START:
            starts_rx = int(radio.ReadDoubleWord(RADIO_STATE)) == RADIO_STATE_RXIDLE
        else:
            raise RuntimeError(f'RadioMedium: task hook at offset {offset:#x}')
        if not starts_rx:
            return
        now_ns = self._clocks[radio]()
        receivable = [entry for entry in held if now_ns - entry[0] <= self._hold_ns
                      and entry[1] == radio.Channel and self._receivable(radio, entry[2])]
        held[:] = receivable[1:]
        if receivable:
            _, _, frame, sender = receivable[0]
            self._deliver(radio, frame, sender)

    @staticmethod
    def _receivable(radio, frame: bytes) -> bool:
        def read(offset):
            return int(radio.ReadDoubleWord(offset))
        return frame.startswith(rx_addresses(read)) and frame_fits(frame, read)


class _PollSelector(selectors.DefaultSelector):
    """Never blocks: virtual time passes only in the emulation."""

    def select(self, timeout=None):
        return super().select(0)


class VirtualLoop(asyncio.SelectorEventLoop):
    """An asyncio loop on virtual time. `run(now_ns, fn)` moves the clock to
    now_ns and, with the loop set as the running loop, runs fn and then every
    callback and timer due by then. `next_deadline_ns()` says when it next
    has work. A drain longer than RUN_ITERATIONS_MAX goes to the exception
    handler and stops the loop for good: what busy-waits would otherwise
    take that budget again at every entry."""

    def __init__(self) -> None:
        super().__init__(_PollSelector())
        self._now_ns = 0
        self._inside = False
        self._stopped = False

    def time(self) -> float:
        return self._now_ns / 1e9

    def run(self, now_ns: int, fn=None) -> None:
        if self._stopped:
            return
        if self._inside:
            raise RuntimeError('VirtualLoop.run entered from inside the loop')
        if now_ns < self._now_ns:
            raise RuntimeError(f'VirtualLoop: virtual time went back from {self._now_ns} ns to {now_ns} ns')
        self._now_ns = now_ns
        self._inside = True
        asyncio.events._set_running_loop(self)
        try:
            if fn is not None:
                fn()
            iterations = 0
            while self._ready or self._timer_due():
                if iterations == RUN_ITERATIONS_MAX:
                    self._stopped = True
                    self.call_exception_handler({'message': f'{RUN_ITERATIONS_MAX} loop iterations at {now_ns} ns '
                                                            'without virtual time passing: something busy-waits '
                                                            'instead of awaiting an event or a sleep; the peer '
                                                            'side stops'})
                    break
                self._run_once()
                iterations += 1
        finally:
            asyncio.events._set_running_loop(None)
            self._inside = False

    def next_deadline_ns(self):
        """The virtual ns the earliest live timer is due at, or None."""
        if self._stopped:
            return None
        live = [handle.when() for handle in self._scheduled if not handle.cancelled()]
        return math.ceil(min(live) * 1e9) if live else None

    def _timer_due(self) -> bool:
        deadline = self.next_deadline_ns()
        return deadline is not None and deadline <= self._now_ns


class H4Pacer:
    """Host-to-controller bytes, one UART frame apart, each only after the
    controller's receiver has started again since the previous byte
    (`on_rx_started`, on the UARTE's RXSTARTED event). Zephyr's driver
    receives one byte per STARTRX, and once it clears ENDRX Renode's UARTE
    writes past that one-byte buffer until the next STARTRX: a byte arriving
    in between is lost. `schedule(delay_ns, fn)` runs fn delay_ns later on the
    phone's clock."""

    def __init__(self, schedule, write) -> None:
        self._schedule = schedule
        self._write = write
        self._queue = collections.deque()
        self._rx_started = False

    def on_rx_started(self) -> None:
        self._rx_started = True

    def send(self, data: bytes) -> None:
        idle = not self._queue
        self._queue.extend(data)
        if idle and self._queue:
            self._schedule(H4_FRAME_NS, self._on_frame)

    def _on_frame(self) -> None:
        if self._rx_started:
            self._rx_started = False
            self._write(self._queue.popleft())
        if self._queue:
            self._schedule(H4_FRAME_NS, self._on_frame)


class _HostPackets:
    """Bumble's controller sink: what the host sends, until the loop drains."""

    def __init__(self) -> None:
        self.packets = collections.deque()

    def on_packet(self, packet) -> None:
        self.packets.append(bytes(packet))


class BleEnvironment:
    """The phone, the H4 link to its controller, the loop and the peer side.
    The constructor adds the phone's machine, before the board's; `attach`
    builds the rest once the board's machine is there. `schema` is the
    loaded peer's {"actions", "props"}, None without one."""

    def __init__(self, config, emulation, repl: str, mips: int) -> None:
        if not isinstance(config, dict) or set(config) != {'peer'}:
            raise ValueError(f'config "ble" must be {{"peer": <path> | null}}, got {config!r}')
        relative = config['peer']
        if relative is not None and not isinstance(relative, str):
            raise ValueError(f'config "ble".peer must be a path or null, got {relative!r}')
        controller_elf = os.environ.get('EMBEDGYM_BLE_CONTROLLER_ELF')
        if not controller_elf:
            raise RuntimeError('EMBEDGYM_BLE_CONTROLLER_ELF is not set (the hci_uart controller ELF of the phone)')
        if not os.path.isfile(controller_elf):
            raise RuntimeError(f'EMBEDGYM_BLE_CONTROLLER_ELF={controller_elf} is not a file')
        path = None
        if relative is not None:
            root = os.environ.get('EMBEDGYM_ROOT')
            if not root:
                raise RuntimeError('EMBEDGYM_ROOT is not set (the testbench root peer paths resolve under)')
            if not os.path.isdir(root):
                raise RuntimeError(f'EMBEDGYM_ROOT={root} is not a directory')
            path = peer_path(Path(root), relative)
        self._config_peer = (relative, path)
        self._controller_elf = controller_elf
        self.schema = None

        from Antmicro.Renode.Core import Range
        from System import UInt32, UInt64

        self._emulation = emulation
        phone = emulation.add_mach(PHONE_MACHINE)
        phone.load_repl(repl)
        phone.sysbus.cpu.internal.PerformanceInMips = UInt32(mips)
        phone.load_elf(controller_elf)
        self._phone_machine = phone
        self._phone = phone.internal
        for name, (address, value) in PHONE_FICR.items():
            self._phone.SystemBus.Tag(Range(address, 4), name, UInt64(value))

    def attach(self, dut, dut_now_ns, quantum_ns: int, log) -> None:
        """Serial execution, the radio medium, the H4 link, Bumble and the
        peer, once the board's machine `dut` exists."""
        from Antmicro.Renode.Core import Range
        from Antmicro.Renode.Peripherals.CPU import ICPUExtensions
        from Antmicro.Renode.Time import TimeInterval
        from System import Action, Array, Byte, Func, Int64, UInt32
        from bumble.device import Device
        from bumble.hci import Address
        from bumble.transport.common import ParserSource

        self._TimeInterval = TimeInterval
        self._Action = Action
        emulation, phone = self._emulation, self._phone_machine
        relative, path = self._config_peer
        # Renode seeds a CPU thread's random stream, which the RNG peripheral
        # draws from, with the UTF-8 byte sum of the thread's name: equal sums
        # would give both machines one stream.
        threads = [ICPUExtensions.GetCPUThreadName(machine.sysbus.cpu.internal, machine.internal) for machine in (dut, phone)]
        if len({sum(name.encode()) for name in threads}) != len(threads):
            raise RuntimeError(f'CPU threads {threads} have equal UTF-8 byte sums, so equal random streams')
        # It walks the machines present, so it comes after the last one.
        emulation.SetGlobalSerialExecution(True)

        # In serial execution a receiver runs up to a quantum apart from the
        # sender, so an RX start within one quantum of a send was listening.
        medium = RadioMedium(quantum_ns, lambda radio, frame, sender: radio.ReceiveFrame(Array[Byte](frame), sender))
        for machine, now_ns in ((dut, dut_now_ns), (phone, self._phone_now_ns)):
            radio = machine.sysbus.radio.internal
            medium.add(radio, now_ns)
            radio.FrameSent += lambda _, frame, radio=radio: medium.on_sent(radio, bytes(frame))

            def on_task(value, offset, radio=radio):
                medium.on_task(radio, int(offset), int(value))
                return value

            machine.internal.SystemBus.SetHookBeforePeripheralWrite[UInt32](
                radio, Func[UInt32, Int64, UInt32](on_task), Range(RADIO_TASKS_RXEN, RADIO_TASKS_START + 4 - RADIO_TASKS_RXEN))

        uart = phone.sysbus.uart0.internal
        self._pending: dict = {}  # scheduled delegates, kept alive until they run
        self._pending_keys = itertools.count()
        self._pacer = H4Pacer(self._schedule, uart.WriteChar)
        self._host_packets = _HostPackets()
        self._wakeup_ns = None
        self._wakeup_generation = 0

        bumble_log = logging.getLogger('bumble')
        bumble_log.setLevel(logging.WARNING)
        bumble_log.propagate = False
        stderr = logging.StreamHandler(sys.stderr)
        stderr.setFormatter(logging.Formatter('[bumble] %(levelname)s %(name)s: %(message)s'))
        bumble_log.addHandler(stderr)

        self.loop = VirtualLoop()
        self.runtime = PeerRuntime(self.loop, dut_now_ns)
        self.runtime.watch(bumble_log)
        self.device = None

        def create_device() -> None:
            source = ParserSource()
            self._source = source
            self.device = Device.with_hci(PHONE_MACHINE, Address(PHONE_ADDRESS), source, self._host_packets)
            self.device.host.on('vendor_event', self._on_vendor_event)

        self._run(create_device)
        if path is not None:
            def load() -> None:
                self.schema = self.runtime.load(path, self.device)
            self._run(load)
        self._run(lambda: self.runtime.spawn(self._power_on()))
        uart.EventTriggered += self._on_uart_event
        uart.CharReceived += self._on_controller_byte
        log(f'phone: {self._controller_elf}, peer {relative}')

    async def _power_on(self) -> None:
        await self.device.power_on()
        if self.runtime.peer is not None:
            self.runtime.spawn(self.runtime.peer.start())

    def check_parked(self, t_ns: int) -> None:
        """The phone's clock at a park is the board's; anything else breaks lockstep."""
        phone_ns = self._phone_now_ns()
        if phone_ns != t_ns:
            raise RuntimeError(f'phone parked at {phone_ns} ns, the board at {t_ns} ns')

    def peer_call(self, name: str) -> None:
        runtime = self._require_peer('peer_call')
        runtime.require_healthy()
        runtime.require_action(name)
        self._run(lambda: runtime.call(name))
        runtime.require_healthy()

    def peer_state(self) -> dict:
        runtime = self._require_peer('peer_state')
        runtime.require_healthy()
        values: dict = {}
        self._run(lambda: values.update(runtime.values()))
        runtime.require_healthy()
        return values

    def _require_peer(self, command: str) -> PeerRuntime:
        if self.runtime.peer is None:
            raise ValueError(f'{command}: no peer is loaded (config "ble": {{"peer": null}})')
        return self.runtime

    def _phone_now_ns(self) -> int:
        on_cpu, cpu = self._phone.SystemBus.TryGetCurrentCPU(None)
        if on_cpu:
            cpu.SyncTime()
        return int(self._phone.ElapsedVirtualTime.TimeElapsed.Ticks)

    def _schedule(self, delay_ns: int, fn) -> None:
        if delay_ns <= 0:
            raise RuntimeError(f'phone: action scheduled {delay_ns} ns from now')
        key = next(self._pending_keys)

        def fire(_) -> None:
            del self._pending[key]
            fn()

        self._pending[key] = self._Action[self._TimeInterval](fire)
        self._phone.ScheduleAction(self._TimeInterval.FromTicks(delay_ns), self._pending[key], None)

    def _run(self, fn=None) -> None:
        """One entry into the loop, then the packets it produced and its next
        wakeup. In a hook, the first clock read syncs the phone's CPU, which
        can run a due action, and so a whole nested entry, before this one
        starts; later syncs in the same hook report no progress."""
        self.loop.run(self._phone_now_ns(), fn)
        while self._host_packets.packets:
            self._pacer.send(self._host_packets.packets.popleft())
        self._arm_wakeup()
        if self.runtime.peer is None and self.runtime.errors:
            raise RuntimeError('phone (no peer loaded):\n' + '\n'.join(self.runtime.errors))

    def _arm_wakeup(self) -> None:
        deadline = self.loop.next_deadline_ns()
        if deadline is None or (self._wakeup_ns is not None and self._wakeup_ns <= deadline):
            return
        self._wakeup_ns = deadline
        self._wakeup_generation += 1
        generation = self._wakeup_generation
        self._schedule(deadline - self._phone_now_ns(), lambda: self._on_wakeup(generation))

    def _on_wakeup(self, generation: int) -> None:
        if generation != self._wakeup_generation:
            return
        self._wakeup_ns = None
        self._run()

    def _on_vendor_event(self, event) -> None:
        failure = controller_assert(bytes(event.data))
        if failure is not None:
            self.runtime.record_text('phone controller', f'assertion failed at {failure[0]}:{failure[1]}; it no longer answers')

    def _on_uart_event(self, offset) -> None:
        if int(offset) == UARTE_EVENTS_RXSTARTED:
            self._pacer.on_rx_started()

    def _on_controller_byte(self, b) -> None:
        self._run(lambda: self._source.parser.feed_data(bytes([int(b)])))
