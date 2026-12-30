"""
Nrf52Manager — nRF52840-DK emulation via Renode (pyrenode3) in a worker subprocess.

Shell mirrors stm32_lib_manager.py; the grading surface (run_to /
run_to_app_start / sync) mirrors esp32_lib_manager.py. Each
start_instance() launches nrf52_worker.py, which loads Renode in its own
process and starts parked; the guest only advances on run_to. Grading mode
only — there is no wall-clock mode for this board.

Events emitted via callback(event_type, data):
  system        {event: 'booting'|'booted'|'crash'}   booted carries peer {actions, props} when a BLE peer loaded
  serial_output {data: str, uart: 0}            — UART0 text, line-buffered
  uart_tx_t     {uart: 0|1, byte: int, t_ns: int} — every byte the firmware sends, stamped;
                uart 1 carries a UART part's traffic and never becomes serial_output
  gpio_change   {pin: int, state: int, t_ns: int}   pin = port*32 + pin; watched pins only
  gpio_dir      {pin: int, dir: int}            — 0=input 1=output
  pwm_duty      {pin: int, duty: float 0..1, frequency: int, t_ns: int}
  part_pin_drive {pin: int, part_pin: str, drive: {voltage, resistance} | None, t_ns: int}
                — a model's own pin, for the part at sensor pin `pin`
  part_state    {pin: int, values: dict, t_ns: int} — the element properties a model reports
  run_stopped   {t_ns}   app_started {t_ns: 0, parked_ns}   sync_done {id}
  peer_result   {id, ok: bool, error?: str}             — answers peer_call
  peer_state    {id, state: dict} | {id, error: str}    — answers peer_state
  error         {message: str}
"""
import asyncio
import base64
import dataclasses
import json
import logging
import os
import pathlib
import subprocess
import sys
import threading
from typing import Callable, Awaitable

from app.services.stm32_lib_manager import _UartBuffer
from app.services.worker_pipes import WorkerEvents, WorkerStdin, WorkerStdinFull

logger = logging.getLogger(__name__)

_WORKER_SCRIPT = pathlib.Path(__file__).parent / 'nrf52_worker.py'
_PLATFORM_REPL = 'platforms/boards/nrf52840dk_nrf52840.repl'
BOARD = 'nrf52840-dk'
CONSOLE_UART = 0

EventCallback = Callable[[str, dict], Awaitable[None]]


class Nrf52Error(Exception):
    """A request this board cannot serve; the route reports it as an error event."""


@dataclasses.dataclass
class _WorkerInstance:
    process:    subprocess.Popen
    stdin:      WorkerStdin
    callback:   EventCallback
    uart_buf:   _UartBuffer
    events:     WorkerEvents
    running:    bool = True


class Nrf52Manager:
    """One Renode worker subprocess per client_id."""

    def __init__(self):
        self._instances: dict[str, _WorkerInstance] = {}
        self._instances_lock = threading.Lock()

    @staticmethod
    def is_available() -> bool:
        root = os.environ.get('EMBEDGYM_RENODE_ROOT', '')
        return (bool(root) and os.path.isfile(os.path.join(root, _PLATFORM_REPL))
                and bool(os.environ.get('DOTNET_ROOT')) and _WORKER_SCRIPT.exists())

    def get_instance(self, client_id: str) -> _WorkerInstance | None:
        with self._instances_lock:
            return self._instances.get(client_id)

    async def start_instance(
        self,
        client_id:    str,
        board_type:   str,
        callback:     EventCallback,
        firmware_b64: str | None,
        sensors:      list,
        watched_pins: list[int],
        grading:      bool,
        ble:          dict | None,
    ) -> None:
        """`ble` is the worker's BLE config ({'peer': path | None}), None for a
        board without BLE; the route has checked the token a peer needs."""
        if not self.is_available():
            raise Nrf52Error(f'{BOARD} needs Renode: set EMBEDGYM_RENODE_ROOT and DOTNET_ROOT')
        if board_type != BOARD:
            raise Nrf52Error(f'unsupported board {board_type!r}; only {BOARD!r}')
        if not grading:
            raise Nrf52Error(f'{BOARD} runs in grading mode only')
        if not firmware_b64:
            raise Nrf52Error('start_nrf52 needs firmware_b64 (an ELF)')

        if client_id in self._instances:
            logger.info('start_instance: %s already running — stopping first', client_id)
            await self.stop_instance(client_id)

        config = {'firmware_b64': firmware_b64, 'machine': BOARD, 'grading': True, 'sensors': sensors,
                  'watched_pins': watched_pins}
        if ble is not None:
            config['ble'] = ble
        logger.info('Launching nrf52_worker for %s (python=%s)', client_id, sys.executable)
        await callback('system', {'event': 'booting'})

        # The worker hosts Bumble and the task's peer: a fixed hash seed keeps
        # every iteration over a set of strings in one order, run to run.
        proc = subprocess.Popen(
            [sys.executable, str(_WORKER_SCRIPT)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={**os.environ, 'PYTHONHASHSEED': '0'},
        )
        assert proc.stdin is not None
        stdin = WorkerStdin(proc.stdin, f'nrf52-stdin-{client_id[:8]}')
        stdin.write((json.dumps(config) + '\n').encode())

        inst = _WorkerInstance(
            process    = proc,
            stdin      = stdin,
            callback   = callback,
            uart_buf   = _UartBuffer(CONSOLE_UART),
            events     = WorkerEvents(asyncio.get_running_loop(), callback),
        )
        with self._instances_lock:
            self._instances[client_id] = inst

        t_out = threading.Thread(target=self._thread_read_stdout, args=(inst, client_id),
                                 daemon=True, name=f'nrf52-stdout-{client_id[:8]}')
        t_err = threading.Thread(target=self._thread_read_stderr, args=(inst, client_id),
                                 daemon=True, name=f'nrf52-stderr-{client_id[:8]}')
        t_out.start()
        t_err.start()

    async def stop_instance(self, client_id: str) -> None:
        with self._instances_lock:
            inst = self._instances.pop(client_id, None)
        if not inst:
            return
        inst.running = False

        text = inst.uart_buf.flush()
        if text:
            await inst.callback('serial_output', {'data': text, 'uart': CONSOLE_UART})

        # A worker inside a long run_to reads the stop only after it; one that
        # never returns is killed.
        inst.stdin.close((json.dumps({'cmd': 'stop'}) + '\n').encode())

        def _wait_and_kill():
            try:
                inst.process.wait(timeout=6.0)
            except subprocess.TimeoutExpired:
                inst.process.kill()
                inst.process.wait()

        await asyncio.to_thread(_wait_and_kill)
        logger.info('Nrf52 WorkerInstance %s shut down', client_id)

    # ── Drives ────────────────────────────────────────────────────────────────

    def set_pin_state(self, client_id: str, pin: int, state_val: int, delay_ns: int | None = None) -> None:
        """Drive a GPIO input (global pin number, port*32 + pin), now or
        delay_ns of virtual time from now."""
        cmd = {'cmd': 'set_pin', 'pin': int(pin), 'value': bool(state_val)}
        if delay_ns is not None:
            cmd['delay_ns'] = int(delay_ns)
        self._write_cmd(self._inst(client_id), cmd)

    async def send_serial_bytes(self, client_id: str, data: bytes, uart_id: int = 0) -> None:
        self._write_cmd(self._inst(client_id), {
            'cmd': 'uart_send', 'uart': int(uart_id), 'data': base64.b64encode(data).decode(),
        })

    def sensor_attach(self, client_id: str, sensor_type: str, pin: int, properties: dict) -> None:
        """Hand a part to the worker, which builds its model or raises for a type it has none for."""
        self._write_cmd(self._inst(client_id), {
            'cmd': 'sensor_attach', 'sensor_type': sensor_type, 'pin': pin,
            **{k: v for k, v in properties.items() if k not in ('sensor_type', 'pin')},
        })

    def sensor_update(self, client_id: str, pin: int, properties: dict) -> None:
        self._write_cmd(self._inst(client_id), {
            'cmd': 'sensor_update', 'pin': pin,
            **{k: v for k, v in properties.items() if k != 'pin'},
        })

    def sensor_detach(self, client_id: str, pin: int) -> None:
        self._write_cmd(self._inst(client_id), {'cmd': 'sensor_detach', 'pin': pin})

    def set_adc(self, client_id: str, channel: int, millivolts: int) -> None:
        """Set an analog input level. `channel` is the AIN number (0-7, the pin),
        not a SAADC CH[n]; the name is kept for the esp32_adc_set message shape."""
        self._write_cmd(self._inst(client_id), {
            'cmd': 'set_adc', 'channel': int(channel), 'millivolts': int(millivolts),
        })

    def watch_pins(self, client_id: str, pins: list[int]) -> None:
        """Replace the GPIOs whose level changes the worker reports."""
        self._write_cmd(self._inst(client_id), {'cmd': 'watch_pins', 'pins': pins})

    # ── Grading (testbench) time control ──────────────────────────────────────

    def run_to(self, client_id: str, t_ns: int) -> None:
        """Advance the parked guest to virtual t_ns; the worker answers run_stopped."""
        self._write_cmd(self._inst(client_id), {'cmd': 'run_to', 't_ns': int(t_ns)})

    def run_to_app_start(self, client_id: str) -> None:
        """The time origin is reset, so the worker answers app_started {t_ns: 0} at once."""
        self._write_cmd(self._inst(client_id), {'cmd': 'run_to_app_start'})

    def sync(self, client_id: str, sync_id: int) -> None:
        """Ordered-channel barrier: sync_done follows every earlier command."""
        self._write_cmd(self._inst(client_id), {'cmd': 'sync', 'id': int(sync_id)})

    # ── BLE peer (grading, while parked) ──────────────────────────────────────

    def peer_call(self, client_id: str, request_id: int, name: str) -> None:
        """Run the BLE peer's action `name`; the worker answers peer_result."""
        self._write_cmd(self._inst(client_id), {'cmd': 'peer_call', 'name': name, 'id': int(request_id)})

    def peer_state(self, client_id: str, request_id: int) -> None:
        """Read the BLE peer's state and checks; the worker answers peer_state."""
        self._write_cmd(self._inst(client_id), {'cmd': 'peer_state', 'id': int(request_id)})

    # ── Internal ──────────────────────────────────────────────────────────────

    def _inst(self, client_id: str) -> _WorkerInstance:
        with self._instances_lock:
            inst = self._instances.get(client_id)
        if inst is None:
            raise Nrf52Error(f'no {BOARD} instance for client {client_id}')
        if inst.process.returncode is not None:
            raise Nrf52Error(f'{BOARD} worker for client {client_id} has exited (code {inst.process.returncode})')
        return inst

    def _write_cmd(self, inst: _WorkerInstance, cmd: dict) -> None:
        try:
            inst.stdin.write((json.dumps(cmd) + '\n').encode())
        except WorkerStdinFull as exc:
            raise Nrf52Error(f'{BOARD} worker: {exc}') from exc

    def _thread_read_stdout(self, inst: _WorkerInstance, client_id: str) -> None:
        # The worker owns fd 1 for protocol only, so every line is one JSON event.
        try:
            assert inst.process.stdout is not None
            for raw in inst.process.stdout:
                raw = raw.strip()
                if not raw:
                    continue
                event = json.loads(raw)
                etype = event.pop('type')
                if etype == 'uart_tx_t':
                    inst.events.dispatch(etype, event)
                    if event['uart'] == CONSOLE_UART:
                        text = inst.uart_buf.feed(event['byte'])
                        if text:
                            inst.events.dispatch('serial_output', {'data': text, 'uart': CONSOLE_UART})
                else:
                    inst.events.dispatch(etype, event)
        except Exception as exc:
            logger.error('[%s] nrf52 worker stream broke: %s', client_id, exc)
            inst.events.dispatch('error', {'message': f'worker stream: {exc}'})
            inst.process.kill()
        finally:
            inst.process.wait()
            rc = inst.process.returncode
            if inst.running:
                logger.warning('[%s] nrf52 worker exited (code %s)', client_id, rc)
                inst.events.dispatch('system', {'event': 'crash', 'reason': 'worker_exit', 'code': rc})

    def _thread_read_stderr(self, inst: _WorkerInstance, client_id: str) -> None:
        assert inst.process.stderr is not None
        for line in inst.process.stderr:
            logger.info('[nrf52-worker:%s] %s', client_id, line.decode(errors='replace').rstrip())


nrf52_manager = Nrf52Manager()
