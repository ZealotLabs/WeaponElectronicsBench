#!/usr/bin/env python3
"""
esp32_worker.py — Standalone ESP32 QEMU subprocess worker.

Runs as a child process of esp32_lib_manager.  Loads libqemu-xtensa in its
own process address space so multiple instances can coexist without DLL state
conflicts.

stdin  line 1 : JSON config
               {"lib_path": "...", "firmware_b64": "...", "machine": "...",
                "watched_pins": [N, ...]}   # GPIOs whose level changes go out (embedgym_parts/gpio_reports.py)
               Optional "grading": true → deterministic testbench mode:
               starts paused (-S) under icount with a seeded RNG, per-byte
               virtual-time-stamped serial, run_to/sync/get_time enabled.
stdin  line 2+: JSON commands
               {"cmd": "set_pin",          "pin": N,       "value": V}
               {"cmd": "set_adc",          "channel": N,   "millivolts": V}
               {"cmd": "set_adc_raw",      "channel": N,   "raw": V}
               {"cmd": "set_adc_waveform", "channel": N,   "samples_u12_b64": "<base64-LE-uint16>", "period_ns": P}
               {"cmd": "uart_send",        "uart": N,      "data": "<base64>"}
               {"cmd": "set_i2c_response", "addr": N,      "response": V}
               {"cmd": "set_spi_response", "response": V}
               {"cmd": "run_to",           "t_ns": N}      # grading only
               {"cmd": "sync",             "id": N}        # grading only
               {"cmd": "get_time"}                         # grading only
               {"cmd": "watch_pins",       "pins": [N, ...]}  # replaces the config's "watched_pins"
               {"cmd": "stop"}

stdout        : JSON event lines (one per line, flushed immediately)
               {"type": "system",       "event": "booted"}
               {"type": "system",       "event": "crash",  "reason": "...", ...}
               {"type": "system",       "event": "reboot", "count": N}
               {"type": "gpio_change",  "pin": N,  "state": V}   # watched pins; + t_ns in grading, but not on a newly watched pin's level
               {"type": "gpio_dir",     "pin": N,  "dir": V}               # + t_ns in grading
               {"type": "gpio_pull",    "pin": N,  "pull": V}   # 0=none 1=up 2=down
               {"type": "uart_tx",      "uart": N, "byte": V}
               {"type": "uart_tx_t",    "uart": N, "byte": V, "t_ns": T}  # grading
               {"type": "run_stopped",  "t_ns": T}                        # grading
               {"type": "sync_done",    "id": N}                          # grading
               {"type": "time",         "t_ns": T}                        # grading
               {"type": "ledc_duty",    "channel": N, "duty_pct": F, "freq_hz": N}  # + t_ns in grading
               {"type": "rmt_event",    "channel": N, ...}
               {"type": "ws2812_update","channel": N, "pixels": [...]}
               {"type": "part_state",   "pin": N, "values": {...}}            # + t_ns in grading; a worker model's element properties
               {"type": "i2c_event",    "bus": N, "addr": N, "event": N, "response": N}
               {"type": "spi_event",    "bus": N, "event": N, "response": N}
               {"type": "error",        "message": "...", "rejected": true}  # rejected: a model refused what the firmware did; absent otherwise
               {"type": "error",        "message": "...", "firmware_fault": true}  # the firmware failed by itself (never started); absent otherwise

stderr        : debug logs (never part of the JSON protocol)
"""
import base64
import ctypes
import json
import os
import queue
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Iterable
from typing import NoReturn

# I2C slave state machines — extracted to a standalone module for testability
try:
    from app.services.esp32_i2c_slaves import (
        I2CWriteSink as _I2CWriteSink,
        ProxySlave   as _ProxySlave,
    )
except ImportError:
    # Fallback: direct import when running from backend/ directory as subprocess
    import importlib.util, pathlib, sys as _sys
    _here = pathlib.Path(__file__).parent
    _spec = importlib.util.spec_from_file_location('esp32_i2c_slaves', _here / 'esp32_i2c_slaves.py')
    _mod  = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
    # Register in sys.modules BEFORE exec — @dataclass looks up cls.__module__
    # there, and crashes with AttributeError on None when missing.
    _sys.modules['esp32_i2c_slaves'] = _mod
    _spec.loader.exec_module(_mod)  # type: ignore[union-attr]
    _I2CWriteSink = _mod.I2CWriteSink  # type: ignore[assignment]
    _ProxySlave   = _mod.ProxySlave    # type: ignore[assignment]

# SPI slaves (Phase 1: SSD168x ePaper). Same fallback dance — when the worker
# runs as a subprocess from backend/ the package import won't resolve.
try:
    from app.services.esp32_spi_slaves import (
        Ssd168xEpaperSlave as _Ssd168xEpaperSlave,
        Uc8159cEpaperSlave as _Uc8159cEpaperSlave,
        Uc8179EpaperSlave as _Uc8179EpaperSlave,
    )
except ImportError:
    import importlib.util, pathlib, sys as _sys
    _here = pathlib.Path(__file__).parent
    _spec = importlib.util.spec_from_file_location('esp32_spi_slaves', _here / 'esp32_spi_slaves.py')
    _mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
    # Same dataclass-needs-sys.modules fix as the i2c fallback above.
    _sys.modules['esp32_spi_slaves'] = _mod
    _spec.loader.exec_module(_mod)  # type: ignore[union-attr]
    _Ssd168xEpaperSlave = _mod.Ssd168xEpaperSlave  # type: ignore[assignment]
    _Uc8159cEpaperSlave = _mod.Uc8159cEpaperSlave  # type: ignore[assignment]
    _Uc8179EpaperSlave = _mod.Uc8179EpaperSlave  # type: ignore[assignment]

# EmbedGym part models: parts/embedgym_parts, on PYTHONPATH.
from embedgym_parts.i2c.bmp280 import BMP280Slave as _BMP280Slave  # noqa: E402
from embedgym_parts.i2c.ds3231 import DS3231Slave as _DS3231Slave  # noqa: E402
from embedgym_parts.mcu_pins import McuPins as _McuPins  # noqa: E402
from embedgym_parts.gpio_reports import GpioReports as _GpioReports  # noqa: E402
from embedgym_parts.pin_drive import pin_drive_emitter as _pin_drive_emitter  # noqa: E402
from embedgym_parts.registry import KEYPAD_PIN_FIELDS as _KEYPAD_PIN_FIELDS, TYPES as _LOCAL_TYPES, Part as _LocalPart  # noqa: E402

# microSD SD-over-SPI slave (synchronous, returns MISO per byte). Same fallback.
try:
    from app.services.esp32_sd_slave import SdSpiSlave as _SdSpiSlave
except ImportError:
    import importlib.util as _ilu_sd, pathlib as _pl_sd, sys as _sys_sd
    _spec_sd = _ilu_sd.spec_from_file_location(
        'esp32_sd_slave', _pl_sd.Path(__file__).parent / 'esp32_sd_slave.py')
    _mod_sd = _ilu_sd.module_from_spec(_spec_sd)  # type: ignore[arg-type]
    _sys_sd.modules['esp32_sd_slave'] = _mod_sd
    _spec_sd.loader.exec_module(_mod_sd)  # type: ignore[union-attr]
    _SdSpiSlave = _mod_sd.SdSpiSlave  # type: ignore[assignment]

# ESP32-S3 eFuse image (ADC calibration block). Same fallback.
try:
    from app.services.esp32_efuse_image import build_esp32s3_efuse_image as _build_esp32s3_efuse_image
except ImportError:
    import importlib.util as _ilu_ef, pathlib as _pl_ef, sys as _sys_ef
    _spec_ef = _ilu_ef.spec_from_file_location(
        'esp32_efuse_image', _pl_ef.Path(__file__).parent / 'esp32_efuse_image.py')
    _mod_ef = _ilu_ef.module_from_spec(_spec_ef)  # type: ignore[arg-type]
    _sys_ef.modules['esp32_efuse_image'] = _mod_ef
    _spec_ef.loader.exec_module(_mod_ef)  # type: ignore[union-attr]
    _build_esp32s3_efuse_image = _mod_ef.build_esp32s3_efuse_image  # type: ignore[assignment]

# ─── stdout helpers ──────────────────────────────────────────────────────────

_stdout_lock = threading.Lock()

# _emit is called from QEMU callback context (the iothread — _on_uart_tx fires
# per UART byte). A blocking stdout write there freezes the ENTIRE guest when
# the parent's pipe fills (64 KB) because the reader stalls: observed as an
# intermittent boot hang right after the ROM log (~the point where the
# accumulated JSON events cross the pipe capacity). Decouple with a bounded
# queue + dedicated writer thread so QEMU never blocks on stdout. Under
# extreme backpressure we drop events (counted, reported on stderr) — losing
# telemetry beats freezing the emulated CPU.
_emit_q: 'queue.Queue[dict | None]' = queue.Queue(maxsize=20000)
_emit_dropped = 0


# Grading mode (testbench): events must never be dropped — a lost gpio_change
# or uart byte silently corrupts a verdict. The CPU is parked while the
# harness observes, so blocking a QEMU callback on the pipe is acceptable
# there in a way it is not for interactive use. Set in main() from config.
_emit_blocking = False


def _emit(obj: dict) -> None:
    """Queue one JSON event line for stdout (never blocks QEMU callbacks,
    except in grading mode where losing an event is worse than blocking)."""
    global _emit_dropped
    if _emit_blocking:
        _emit_q.put(obj)
        return
    try:
        _emit_q.put_nowait(obj)
    except queue.Full:
        _emit_dropped += 1
        if _emit_dropped % 1000 == 1:
            sys.stderr.write(f'[esp32_worker] WARNING: stdout backpressure, '
                             f'{_emit_dropped} events dropped\n')
            sys.stderr.flush()


def _emit_writer_loop() -> None:
    """Drain the event queue to stdout. Runs on its own thread for the whole
    worker lifetime; a None sentinel (posted at shutdown) ends the loop."""
    while True:
        obj = _emit_q.get()
        if obj is None:
            return
        lines = [json.dumps(obj)]
        done = False
        # Opportunistically batch whatever else is queued into one write.
        try:
            while True:
                nxt = _emit_q.get_nowait()
                if nxt is None:
                    done = True
                    break
                lines.append(json.dumps(nxt))
        except queue.Empty:
            pass
        with _stdout_lock:
            sys.stdout.write('\n'.join(lines) + '\n')
            sys.stdout.flush()
        if done:
            return


threading.Thread(target=_emit_writer_loop, name='emit-writer', daemon=True).start()


def _log(msg: str) -> None:
    """Write a debug message to stderr (invisible to parent's stdout reader)."""
    sys.stderr.write(f'[esp32_worker] {msg}\n')
    sys.stderr.flush()


def build_qemu_args(machine: str, rom_dir: bytes, firmware_path: str,
                    wifi_enabled: bool, wifi_hostfwd_port: int,
                    wifi_ap_hostfwd_port: int,
                    grading: bool, efuse_path: str | None) -> list:
    """QEMU argv for the given config. Module-level so tests can cover it
    without booting a library.

    `efuse_path` is the S3's eFuse image (esp32_efuse_image.py), required for
    S3 machines and refused for the others: the S3 machine instantiates
    nvram.esp32s3.efuse without binding a drive, so the block is handed to it
    with -global; the other machines' eFuse models have a different layout."""
    if machine.startswith('esp32s3') != (efuse_path is not None):
        raise ValueError(f'efuse image required for esp32s3 machines and only '
                         f'them: machine={machine!r} efuse_path={efuse_path!r}')
    args_list = [
        b'qemu',
        b'-M', machine.encode(),
        b'-nographic',
        b'-L', rom_dir,
        b'-drive', f'file={firmware_path},if=mtd,format=raw'.encode(),
    ]
    if efuse_path is not None:
        args_list.extend([
            b'-drive', f'file={efuse_path},if=none,format=raw,id=efuse'.encode(),
            b'-global', b'driver=nvram.esp32s3.efuse,property=drive,value=efuse',
        ])

    if grading:
        # Deterministic grading: start paused (-S; the harness resumes via
        # run_to) and run under icount with sleep=off so virtual time is a
        # pure function of executed instructions — identical transcripts
        # run-to-run, and vTaskDelay-bound sketches warp faster than
        # real time. align=off because there is no realtime to align to.
        args_list.extend([b'-S', b'-icount', b'shift=3,sleep=off,align=off'])
        # Seeded guest RNG: the RNG peripheral and the WiFi power manager's
        # random word, which the WiFi and lwIP stacks draw on.
        args_list.extend([b'-seed', b'1'])
    elif 'c3' in machine:
        # Deterministic instruction counting for stable timers.
        # Required for ESP32-C3 boot (RISC-V needs deterministic timing).
        # For ESP32 (Xtensa), -icount is NOT used outside grading: the WiFi
        # AP beacon timer runs on QEMU_CLOCK_REALTIME, so decoupling virtual
        # time from real time can cause beacon delivery issues on
        # slow/virtualized hosts.
        args_list.extend([b'-icount', b'3'])

    # ── WiFi NIC (slirp user-mode networking) ──────────────────────────────
    if wifi_enabled:
        if machine == 'esp32s3-picsimlab':
            nic_model = 'esp32s3_wifi'
        elif machine == 'esp32c3-picsimlab':
            if grading:
                # The fork resets the C3 eFuse before realize allocates its
                # mirror, so QEMU aborts at startup with this NIC.
                raise ValueError('ESP32-C3 WiFi is not supported in grading: QEMU aborts at startup')
            nic_model = 'esp32c3_wifi'
        elif machine == 'esp32-picsimlab':
            nic_model = 'esp32_wifi'
        else:
            raise ValueError(f'no WiFi NIC model for machine {machine!r}')
        nic_arg = f'user,model={nic_model},net=192.168.4.0/24'
        if wifi_hostfwd_port:
            nic_arg += f',hostfwd=tcp::{wifi_hostfwd_port}-192.168.4.15:80'
        if wifi_ap_hostfwd_port:
            # The device's own SoftAP address (default AP IP), for provisioning.
            nic_arg += f',hostfwd=tcp::{wifi_ap_hostfwd_port}-192.168.4.1:80'
        args_list.extend([b'-nic', nic_arg.encode()])
        _log(f'WiFi enabled: -nic {nic_arg}')

    return args_list


# ─── GPIO pinmap (identity: slot i → GPIO i-1) ──────────────────────────────
# ESP32 has 40 GPIOs (0-39), ESP32-C3 only has 22 (0-21).
# The pinmap is rebuilt after reading config (see main()), defaulting to ESP32.

_GPIO_COUNT = 40
_PINMAP = (ctypes.c_int16 * (_GPIO_COUNT + 1))(
    _GPIO_COUNT,
    *range(_GPIO_COUNT),
)


def _build_pinmap(gpio_count: int):
    """Build a pinmap array for the given GPIO count."""
    global _GPIO_COUNT, _PINMAP
    _GPIO_COUNT = gpio_count
    _PINMAP = (ctypes.c_int16 * (gpio_count + 1))(
        gpio_count,
        *range(gpio_count),
    )

# ─── ctypes callback types ───────────────────────────────────────────────────

_WRITE_PIN = ctypes.CFUNCTYPE(None,            ctypes.c_int,   ctypes.c_int)
_DIR_PIN   = ctypes.CFUNCTYPE(None,            ctypes.c_int,   ctypes.c_int)
_I2C_EVENT = ctypes.CFUNCTYPE(ctypes.c_int,    ctypes.c_uint8, ctypes.c_uint8, ctypes.c_uint16)
_SPI_EVENT = ctypes.CFUNCTYPE(ctypes.c_uint8,  ctypes.c_uint8, ctypes.c_uint16)
_UART_TX   = ctypes.CFUNCTYPE(None,            ctypes.c_uint8, ctypes.c_uint8)
_RMT_EVENT = ctypes.CFUNCTYPE(None,            ctypes.c_uint8, ctypes.c_uint32, ctypes.c_uint32)
# Synchronous GPIO Matrix routing callback. Fires on every guest write
# to GPIO_FUNCx_OUT_SEL_CFG_REG with the full 9-bit signal_id; replaces
# the 100 ms poll path in _refresh_signal_routing() once the prod
# burn-in window confirms parity. Requires libqemu-{xtensa,riscv32}
# 1.1.0+; older binaries omit the field and the placeholder runs.
_GPIO_MATRIX_CB = ctypes.CFUNCTYPE(None,        ctypes.c_int, ctypes.c_int)
# Batched write-only SPI: (id, const uint8_t *mosi, int len). Collapses the
# per-byte picsimlab_spi_event ctypes crossing for TFT-style bulk writes.
# Trailing field — older libqemu builds (without the C-side batch path) simply
# never call it and fall back to per-byte picsimlab_spi_event.
_SPI_BATCH = ctypes.CFUNCTYPE(None, ctypes.c_uint8, ctypes.POINTER(ctypes.c_uint8), ctypes.c_int)
# A QEMU model rejecting an operation of the firmware, with its message; the
# guest stops after it. Trailing field: older libqemu builds abort instead.
_REJECT = ctypes.CFUNCTYPE(None, ctypes.c_char_p)


class _CallbacksT(ctypes.Structure):
    _fields_ = [
        ('picsimlab_write_pin',         _WRITE_PIN),
        ('picsimlab_dir_pin',           _DIR_PIN),
        ('picsimlab_i2c_event',         _I2C_EVENT),
        ('picsimlab_spi_event',         _SPI_EVENT),
        ('picsimlab_uart_tx_event',     _UART_TX),
        ('pinmap',                      ctypes.c_void_p),
        ('picsimlab_gpio_matrix_cb',    _GPIO_MATRIX_CB),
        ('picsimlab_rmt_event',         _RMT_EVENT),
        ('picsimlab_spi_event_batch',   _SPI_BATCH),
        ('picsimlab_reject_event',      _REJECT),
    ]


# ─── RMT / WS2812 NeoPixel decoder ───────────────────────────────────────────

_WS2812_HIGH_THRESHOLD = 48  # RMT ticks; high pulse > threshold → bit 1


def _decode_rmt_item(value: int) -> tuple[int, int, int, int]:
    """Unpack a 32-bit RMT item → (level0, duration0, level1, duration1)."""
    level0    = (value >> 31) & 1
    duration0 = (value >> 16) & 0x7FFF
    level1    = (value >> 15) & 1
    duration1 =  value        & 0x7FFF
    return level0, duration0, level1, duration1


class _RmtDecoder:
    """Accumulate RMT items for one channel; flush complete WS2812 frames."""

    def __init__(self, channel: int):
        self.channel  = channel
        self._bits:   list[int] = []
        self._pixels: list[dict] = []

    @staticmethod
    def _bits_to_byte(bits: list[int], offset: int) -> int:
        val = 0
        for i in range(8):
            val = (val << 1) | bits[offset + i]
        return val

    def feed(self, value: int) -> list[dict] | None:
        """
        Process one RMT item.
        Returns a list of {r, g, b} pixel dicts on end-of-frame, else None.
        """
        level0, dur0, _, dur1 = _decode_rmt_item(value)

        # Reset pulse (both durations zero) signals end of frame
        if dur0 == 0 and dur1 == 0:
            pix = list(self._pixels)
            self._pixels.clear()
            self._bits.clear()
            return pix or None

        # Classify the high pulse → bit 1 or bit 0
        if level0 == 1 and dur0 > 0:
            self._bits.append(1 if dur0 > _WS2812_HIGH_THRESHOLD else 0)

        # Every 24 bits → one GRB pixel → convert to RGB
        while len(self._bits) >= 24:
            g = self._bits_to_byte(self._bits, 0)
            r = self._bits_to_byte(self._bits, 8)
            b = self._bits_to_byte(self._bits, 16)
            self._pixels.append({'r': r, 'g': g, 'b': b})
            self._bits = self._bits[24:]

        return None


# ─── GPIO ownership ───────────────────────────────────────────────────────────

GPIO_SENSOR_TYPES = frozenset({
    'dht22', 'dht11', 'ds18b20', 'hc-sr04', 'pir-motion-sensor', 'shock-sensor',
    'ky-040', 'membrane-keypad',
})
# For these the frontend's `pin` is a virtual 200 + addr slot, not a GPIO.
I2C_SENSOR_TYPES = frozenset({
    'mpu6050', 'bmp280', 'bme280', 'ltr390', 'hmc5883l', 'amg8833', 'max17048', 'mpr121', 'vl53l0x', 'sgp40',
    'pmsa003i', 'max32664', 'mlx90614', 'drv2605l', 'ds1307', 'ds3231', 'ssd1306', 'pcf8574',
})


def i2c_pins_match(machine: str, bus: int, sda: int, scl: int, in_sel, out_sel) -> bool:
    signals = {
        'esp32s3-picsimlab': ((90, 89), (92, 91)),
        'esp32-picsimlab': ((30, 29), (96, 95)),
        'esp32c3-picsimlab': ((54, 53),),
    }.get(machine, ())
    if not 0 <= bus < len(signals) or sda == scl:
        return False
    for pin, signal in zip((sda, scl), signals[bus]):
        if not 0 <= pin < len(out_sel):
            return False
        if in_sel[signal] & 0xff != 0x80 | pin or out_sel[pin] & 0x3ff != signal:
            return False
    return True


def sensor_i2c_pins(sensor: dict) -> tuple[int, int]:
    pins = tuple(sensor.get(key) for key in ('sda_pin', 'scl_pin'))
    if any(type(pin) is not int or not 0 <= pin <= 48 for pin in pins) or pins[0] == pins[1]:
        raise ValueError('I2C sensor requires distinct sda_pin and scl_pin GPIOs')
    return pins

# For these the frontend's `pin` is the GPIO the part's TX (data out) wires to.
UART_SENSOR_TYPES = frozenset({'pa1616s'})
# Further GPIOs a model drives or reads, by the prop the frontend sends. An
# unwired pin is an absent key.
EXTRA_PIN_KEYS = {
    'hc-sr04': ('echo_pin',),
    'ky-040': ('dt_pin', 'sw_pin'),
    'membrane-keypad': _KEYPAD_PIN_FIELDS,
    'ltr390': ('int_pin',),
    'hmc5883l': ('int_pin',),
    'amg8833': ('int_pin',),
    'max17048': ('int_pin', 'qstart_pin'),
    'mpr121': ('int_pin', *(f'e{n}_pin' for n in range(4, 12))),
    'max32664': ('rst_pin', 'mfio_pin'),
    'pa1616s': ('rx_pin', 'fix_pin', 'pps_pin'),
}
EPAPER_PIN_KEYS = ('dc_pin', 'cs_pin', 'rst_pin', 'busy_pin')   # unwired = -1


def sensor_gpios(sensor_type: str, pin: int, props: dict) -> list[int]:
    """Every GPIO the worker's model for one sensor owns."""
    if sensor_type == 'epaper-ssd168x':
        return [int(props[k]) for k in EPAPER_PIN_KEYS if int(props[k]) >= 0]
    elif sensor_type == 'custom-chip':
        return []
    elif sensor_type == 'hm10':
        return [int(props[k]) for k in ('tx_pin', 'rx_pin') if props.get(k) is not None] + \
            [int(net['gpio']) for net in props['pads'].values() if net['gpio'] is not None]
    elif sensor_type in GPIO_SENSOR_TYPES or sensor_type in UART_SENSOR_TYPES:
        gpios = [pin]
    elif sensor_type == 'bme280' and props.get('transport') == 'spi':
        gpios = [pin]                       # the CS GPIO
    elif sensor_type in I2C_SENSOR_TYPES:
        gpios = []
    else:
        raise ValueError(f'unknown sensor_type {sensor_type!r}')
    return gpios + [int(props[k]) for k in EXTRA_PIN_KEYS.get(sensor_type, ())
                    if props.get(k) is not None]


class GpioOwners:
    """Which sensor model owns each GPIO. Two models on one pin fight over the
    level: the loser reads the winner's output and misbehaves silently, which
    is worse to debug than a refused attach."""

    def __init__(self) -> None:
        self._owner: dict[int, str] = {}

    def claim(self, owner: str, gpios: Iterable[int]) -> None:
        gpios = list(gpios)
        for g in gpios:
            held = self._owner.get(g)
            if held is not None and held != owner:
                raise ValueError(f'GPIO{g} claimed by {owner} is already owned by {held}')
        for g in gpios:
            self._owner[g] = owner

    def release(self, owner: str) -> None:
        for g in [g for g, o in self._owner.items() if o == owner]:
            del self._owner[g]


def _fatal(message: str) -> NoReturn:
    """Report an unrecoverable error on the event stream, then exit non-zero.
    The emit writer is a daemon thread, so drain it first or the frame dies
    with the process and the client sees only an exit code."""
    _log(message)
    _emit({'type': 'error', 'message': message})
    _emit_q.put(None)
    for t in threading.enumerate():
        if t.name == 'emit-writer':
            t.join(timeout=2.0)
    os._exit(1)


# ─── Main ─────────────────────────────────────────────────────────────────────

def main() -> None:  # noqa: C901  (complexity OK for inline worker)
    # ── 1. Read config from stdin ─────────────────────────────────────────────
    # Config and commands come through one reader: a second reader on the
    # same pipe would miss the command lines this one buffered.
    _commands = os.fdopen(os.dup(0), 'r')
    raw_cfg = _commands.readline()
    if not raw_cfg.strip():
        _log('No config received on stdin — exiting')
        os._exit(1)
    try:
        cfg = json.loads(raw_cfg)
    except Exception as exc:
        _log(f'Bad config JSON: {exc}')
        os._exit(1)

    lib_path          = cfg['lib_path']
    firmware_b64      = cfg['firmware_b64']
    machine           = cfg.get('machine', 'esp32-picsimlab')
    initial_sensors   = cfg.get('sensors', [])
    wifi_enabled      = cfg.get('wifi_enabled', False)
    wifi_hostfwd_port = cfg.get('wifi_hostfwd_port', 0)
    wifi_ap_hostfwd_port = cfg.get('wifi_ap_hostfwd_port', 0)
    sd_card_cfg       = cfg.get('sd_card')  # {'image_b64': ...} when a microSD is wired
    grading           = cfg.get('grading', False)
    watched_pins      = cfg['watched_pins']

    # Grading (testbench) mode: deterministic run-to-virtual-time. The guest
    # starts paused (-S), runs under icount, and only advances when the
    # harness sends run_to.
    if grading:
        global _emit_blocking
        _emit_blocking = True

    # microSD card (SD-over-SPI). The frontend builds a FAT16 image (auto-copied
    # project files + paid uploads) and ships it here; SdSpiSlave serves it
    # synchronously over the SPI bus (returns MISO per byte). Single-device on
    # the bus for now — CS gating is a later refinement.
    _sd_slave = None
    if sd_card_cfg and sd_card_cfg.get('image_b64'):
        try:
            _sd_slave = _SdSpiSlave(base64.b64decode(sd_card_cfg['image_b64']))
            _log('[sd] microSD attached')
        except Exception as _e:  # noqa: BLE001
            _log(f'[sd] failed to attach microSD: {_e!r}')

    # Adjust GPIO pinmap based on chip: ESP32-C3 has only 22 GPIOs; the
    # ESP32-S3 has 49 (GPIO0..48). The identity pinmap's length is what
    # picsimlab_wire_gpio iterates, so the S3 needs 49 for pins 40..48 to be
    # wired to the host (bank-1 named outputs in the widened esp32_gpio model).
    if 'c3' in machine:
        _build_pinmap(22)
    elif 's3' in machine:
        _build_pinmap(49)

    # ── 2. Load DLL ───────────────────────────────────────────────────────────
    _MINGW64_BIN = r'C:\msys64\mingw64\bin'
    if os.name == 'nt' and os.path.isdir(_MINGW64_BIN):
        os.add_dll_directory(_MINGW64_BIN)
    try:
        lib_size = os.path.getsize(lib_path) if os.path.isfile(lib_path) else 0
        _log(f'Loading library: {lib_path} ({lib_size} bytes)')
        lib = ctypes.CDLL(lib_path)
    except Exception as exc:
        _emit({'type': 'error', 'message': f'Cannot load DLL: {exc}'})
        os._exit(1)
    lib.qemu_picsimlab_get_internals.restype = ctypes.c_void_p

    # qemu_picsimlab_uart_receive() injects a UART-RX interrupt into the guest CPU.
    # QEMU asserts the BQL is held at that point, so the caller MUST hold it.
    # Acquire it before every uart_receive call and release immediately after.
    # QEMU 9.x renamed the symbols (qemu_mutex_lock_iothread_impl → bql_lock_impl
    # etc.), and the shipped libqemu builds carry only the new names — try both
    # so the lock actually engages regardless of library vintage.
    _lock_iothread   = None
    _unlock_iothread = None
    for _lock_name, _unlock_name in (
        ('qemu_mutex_lock_iothread_impl', 'qemu_mutex_unlock_iothread'),
        ('bql_lock_impl', 'bql_unlock'),
    ):
        try:
            _lock_iothread   = getattr(lib, _lock_name)
            _lock_iothread.restype  = None
            _lock_iothread.argtypes = [ctypes.c_char_p, ctypes.c_int]
            _unlock_iothread = getattr(lib, _unlock_name)
            _unlock_iothread.restype  = None
            _unlock_iothread.argtypes = []
            break
        except AttributeError:
            _lock_iothread   = None
            _unlock_iothread = None
    if _lock_iothread is None:
        _log('WARNING: no BQL lock symbol found — uart/pin injection unlocked')

    # Predicate: is the iothread lock currently held by this thread?
    # Used to avoid re-acquiring when we're already inside a QEMU callback
    # (e.g., chip's vx_uart_write fired from inside _on_uart_tx).
    _iothread_locked = None
    for _locked_name in ('qemu_mutex_iothread_locked', 'bql_locked'):
        try:
            _iothread_locked = getattr(lib, _locked_name)
            _iothread_locked.restype  = ctypes.c_bool
            _iothread_locked.argtypes = []
            break
        except AttributeError:
            _iothread_locked = None

    # qemu_system_shutdown_request() schedules a clean shutdown from inside
    # the QEMU main-loop thread (which owns the AIO context).  Calling
    # qemu_cleanup() directly from a Python thread (the command loop) triggers
    # the "blk_exp_close_all_type: in_aio_context_home_thread" assertion
    # because the block device teardown happens on the wrong thread.
    # SHUTDOWN_CAUSE_HOST_SIGNAL = 3 (matches the constant in qapi/run-state.json)
    try:
        _shutdown_request = lib.qemu_system_shutdown_request
        _shutdown_request.restype  = None
        _shutdown_request.argtypes = [ctypes.c_int]
    except AttributeError:
        _shutdown_request = None

    # ── ESP32-CAM frame injection ─────────────────────────────────────────
    # Exported by hw/misc/esp32_i2s_cam.c (the OV2640+I²S patch). When the
    # symbol is absent (= stock library, no camera patch yet), we keep a
    # no-op so the worker stays compatible with un-patched libraries.
    try:
        _push_camera_frame_c = lib.velxio_push_camera_frame
        _push_camera_frame_c.restype  = None
        _push_camera_frame_c.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
        def _push_camera_frame(payload: bytes) -> None:
            buf = ctypes.c_char_p(payload) if payload else None
            n = len(payload) if payload else 0
            if _lock_iothread:
                _lock_iothread(b'esp32_worker.py:camera', 0)
            try:
                _push_camera_frame_c(buf, n)
            finally:
                if _unlock_iothread:
                    _unlock_iothread()
    except AttributeError:
        def _push_camera_frame(payload: bytes) -> None:
            # Stock library — no camera support compiled in. The first
            # time we hit this path we emit a warning so the user
            # understands why fb_get returns nothing; subsequent calls
            # are silent.
            if not getattr(_push_camera_frame, '_warned', False):
                _log('camera_frame: velxio_push_camera_frame symbol '
                     'missing — rebuild libqemu-xtensa with the '
                     'OV2640+I²S patch (test/test-esp32-cam/autosearch).')
                _push_camera_frame._warned = True  # type: ignore[attr-defined]

    # ── 3. Write firmware to a temp file ──────────────────────────────────────
    try:
        # The compiler trims trailing 0xFF padding before serializing (issue
        # #101 — full 4 MB images blew nginx buffers). Re-pad here so QEMU's
        # MTD layer sees a valid power-of-2 flash size.
        # Imported via fallback because this file runs as a subprocess and
        # `app.*` is not on sys.path; mirrors the esp32_i2c_slaves pattern
        # at the top of the file.
        try:
            from app.services.esp32_flash_image import pad_to_flash_size  # type: ignore[import-not-found]
        except ImportError:
            import importlib.util as _ilu, pathlib as _pl
            _spec = _ilu.spec_from_file_location(
                'esp32_flash_image',
                _pl.Path(__file__).parent / 'esp32_flash_image.py',
            )
            _mod = _ilu.module_from_spec(_spec)  # type: ignore[arg-type]
            _spec.loader.exec_module(_mod)  # type: ignore[union-attr]
            pad_to_flash_size = _mod.pad_to_flash_size
        fw_bytes = pad_to_flash_size(base64.b64decode(firmware_b64))
        tmp = tempfile.NamedTemporaryFile(suffix='.bin', delete=False)
        tmp.write(fw_bytes)
        tmp.close()
        firmware_path: str | None = tmp.name
    except Exception as exc:
        _emit({'type': 'error', 'message': f'Firmware decode error: {exc}'})
        os._exit(1)

    # The eFuse device opens its block read/write, so each session gets its
    # own copy of the image next to the firmware.
    efuse_path: str | None = None
    if machine.startswith('esp32s3'):
        tmp = tempfile.NamedTemporaryFile(suffix='.efuse.bin', delete=False)
        tmp.write(_build_esp32s3_efuse_image())
        tmp.close()
        efuse_path = tmp.name

    rom_dir   = os.path.dirname(lib_path).encode()
    args_list = build_qemu_args(machine, rom_dir, firmware_path,
                                wifi_enabled, wifi_hostfwd_port,
                                wifi_ap_hostfwd_port, grading, efuse_path)

    argc = len(args_list)
    argv = (ctypes.c_char_p * argc)(*args_list)

    # ── 4. Shared mutable state ───────────────────────────────────────────────
    _stopped       = threading.Event()      # set on "stop" command
    _init_done     = threading.Event()      # set when qemu_init() returns
    _sensors_ready = threading.Event()      # set after pre-registering initial sensors
    _i2c_responses: dict[int, int] = {}     # 7-bit addr → response byte (simple)
    _i2c_slaves:    dict = {}               # 7-bit addr → I2C slave/sink instance
    _spi_response   = [0xFF]                # MISO byte for SPI transfers (default)

    # SPI sensor slaves (bme280 over SPI) keyed by the GPIO their CS wires to.
    # A slave is selected while that GPIO is low — whether the firmware drives
    # it with gpio_set_level or GPSPI2's hardware CS does, which _on_spi_event
    # maps back to the GPIO the matrix routed FSPICS<lane>_OUT to.
    _spi_slaves_by_cs: dict[int, object] = {}
    _spi_active_slave: list = [None]
    _fspics_gpio: dict[int, int] = {}       # GPSPI2 CS lane → routed GPIO
    _unrouted_cs_logged: set = set()

    # Custom-chip runtimes that registered their respective protocols at chip_setup.
    # Mutated when sensor_type=='custom-chip' is processed in initial_sensors.
    _chip_uart_runtimes: list = []          # runtimes that called vx_uart_attach
    _chip_spi_runtimes:  list = []          # runtimes that called vx_spi_attach
    _chip_timer_runtimes: list = []         # runtimes with active timers
    _chip_pin_watch_runtimes: list = []     # runtimes that called vx_pin_watch

    # ePaper SSD168x slaves keyed by frontend component_id. The slave decodes
    # SPI bytes; on MASTER_ACTIVATION it emits an `epaper_update` WS frame.
    # `dc_pin` / `cs_pin` / `rst_pin` (gpio numbers) are tracked via
    # `_on_pin_change`; an active slave is one whose `cs_low` is True.
    _epaper_slaves: dict = {}
    # Per-slave runtime state keyed identically: dict with keys
    #   'slave', 'dc_pin', 'cs_pin', 'rst_pin', 'busy_pin', 'cs_low',
    #   'dc_high', 'refresh_ms'.
    _epaper_state: dict = {}

    # Live GPIO state tracked from QEMU's _on_pin_change callback. Custom-chip
    # runtimes' vx_pin_read consults this to see what the firmware just drove.
    _pin_state: dict[int, int] = {}
    # Pin direction from _on_dir_change (1 = firmware drives it), keyed by
    # GPIO. A model needs it: an output driving HIGH and an input with a
    # pull-up look the same in _pin_state.
    _pin_dir: dict[int, int] = {}
    # GPIOs whose firmware level or direction a model reads → the callback
    # that hands the change to it (a embedgym_parts/registry.py part's watched pins,
    # the HM-10's pads). Called on the QEMU thread, BQL held.
    _pin_watchers: dict[int, Callable[[], None]] = {}
    # A embedgym_parts/registry.py part's DATA line by GPIO, and the on_edge(high,
    # t_ns) of one timing the levels the firmware writes on a GPIO.
    _lines: dict[int, '_LocalLine'] = {}
    _edge_watchers: dict[int, Callable[[bool, int], None]] = {}
    # A embedgym_parts/registry.py part's UART pins.
    _local_uarts: list['_LocalUart'] = []
    _rmt_decoders:  dict[int, _RmtDecoder] = {}
    _uart0_buf      = bytearray()           # accumulate UART0 for crash detection
    _reboot_count   = [0]
    _crashed        = [False]
    _camera_frame_count = [0]               # ESP32-CAM frame trace counter
    _CRASH_STR      = b'Cache disabled but cached memory region accessed'
    _REBOOT_STR     = b'Rebooting...'

    # ── App-start handshake ───────────────────────────────────────────────
    # Testbench builds link a --wrap shim that prints this marker to UART0 at
    # application start (app_main on native IDF, setup() on Arduino). We strip
    # it from the UART stream in every mode and on every boot and, in grading
    # mode, record the first marker's first-byte virtual timestamp as the
    # test's t=0. What goes downstream
    # instead is a readable line stamped 1 ns before the marker: the last line
    # of the boot phase, so it is negative once the harness rebases to app
    # start (no `parse` sees it) and readable in the serial dumps agents get.
    # The marker's first byte does not recur later in the sequence, so a
    # restart-on-mismatch match is exact.
    _MARKER = b'\x01VLX-APP\x02'
    _MARKER_TEXT = b'app start\n'
    _mk_len = [0]                  # length of the marker prefix matched so far
    _mk_buf: list = []             # [(byte, t_ns)] held during a partial match
    _app_start_ns = [None]         # virtual ns of app start, once seen
    _app_start_pending = [False]   # a run_to_app_start is awaiting the marker
    _rebooted_before_app_start = [False]
    _app_start_hooks: list = []    # fn(t_ns), called once when the marker completes
    # Virtual-time backstop for a binary with no app-start marker. App start
    # lands at ~0.5 s of virtual time, so 3 s is ample headroom. It is kept
    # well under the harness's own wall-clock cap (EMBEDGYM_TIMEOUT_MS, 240 s for
    # ESP): the guest runs free here, and 10 s of virtual time took ~240 s of
    # wall-clock, which raced that cap and would have replaced this specific
    # diagnostic with a generic "no result from browser" on a slower host.
    # Only reached on the failure path — a marker that arrives re-arms the
    # timer to fire immediately, so this never delays a healthy run.
    _APP_START_TIMEOUT_NS = 3_000_000_000

    # ── Signal routing (GPIO Matrix mirror) ───────────────────────────────
    # The SignalRouter owns the per-GPIO routing table that the firmware
    # writes through `GPIO_FUNCx_OUT_SEL_CFG_REG[x]`. We currently fill it
    # by polling `gpio_out_sel[40]` once every 100 ms in the LEDC poll
    # thread (and diffing); the C-side plugin will gain a synchronous
    # callback in a future bump that turns the poll into a push without
    # touching this code path.
    #
    # The old `_ledc_gpio_map: dict[int, int]` (channel → gpio) has been
    # subsumed by the router's reverse index — call
    # `_signal_router.pins_for_signal(SIG_LEDC_*+channel)` instead.
    #
    # `app.*` is not on sys.path inside this subprocess; mirror the same
    # importlib fallback pattern used for esp32_flash_image (further down
    # this file) so the worker can find its sibling modules without
    # depending on the backend's package layout.
    try:
        from app.services.signal_router import SignalRouter  # type: ignore[import-not-found] # noqa: E402
        from app.services.esp32_signals import (  # type: ignore[import-not-found] # noqa: E402
            SIG_LEDC_HS_CH0_OUT_IDX,
            SIG_LEDC_LS_CH_LAST,
        )
    except ImportError:
        import importlib.util as _ilu, pathlib as _pl
        _here = _pl.Path(__file__).parent
        for _name in ('signal_router', 'esp32_signals'):
            _spec = _ilu.spec_from_file_location(_name, _here / f'{_name}.py')
            _mod = _ilu.module_from_spec(_spec)  # type: ignore[arg-type]
            _spec.loader.exec_module(_mod)        # type: ignore[union-attr]
            sys.modules[_name] = _mod
        SignalRouter = sys.modules['signal_router'].SignalRouter
        SIG_LEDC_HS_CH0_OUT_IDX = sys.modules['esp32_signals'].SIG_LEDC_HS_CH0_OUT_IDX
        SIG_LEDC_LS_CH_LAST = sys.modules['esp32_signals'].SIG_LEDC_LS_CH_LAST
    _signal_router = SignalRouter()

    # ── Per-machine LEDC / GPIO-Matrix layout ─────────────────────────────
    # The frontend speaks the classic-ESP32 signal namespace (HS 71-78,
    # LS 79-86; esp32-signals.ts) and unified channels 0-15. The S3's LEDC
    # is low-speed-only, signals 73-80, duty array indexed 0-7 (IDF
    # soc/esp32s3/gpio_sig_map.h), so the worker emits them as classic LS
    # channels 8-15 / signals 79-86.
    #
    # get_internals(2) is `gpio_out_sel[]`, indexed by GPIO number on every
    # machine: the library decodes each chip's own FUNCn_OUT_SEL block (the
    # S3's at 0x554, qemu-lcgamboa c97f36f16d) and the matrix callback passes
    # the same index. A library older than that decoded the S3 through the
    # classic 0x530 block and landed every S3 write 9 words late; the
    # testbench's ledc_routing_probe.py fails against such a library.
    if 's3' in machine:
        _ledc_sig_base, _ledc_sig_last = 73, 80
        _ledc_emit_channel_offset = 8            # → classic LS bank
        _ledc_sig_emit_delta = 79 - 73           # → classic LS signal ids
        _out_sel_count = 49
        # GPSPI2 chip selects (soc/esp32s3/gpio_sig_map.h FSPICS0..2_OUT_IDX);
        # the hardware-CS → GPIO mapping exists only on the S3 machine.
        _FSPICS0_OUT_IDX, _FSPICS2_OUT_IDX = 110, 112
    else:
        _ledc_sig_base, _ledc_sig_last = SIG_LEDC_HS_CH0_OUT_IDX, SIG_LEDC_LS_CH_LAST
        _ledc_emit_channel_offset = 0
        _ledc_sig_emit_delta = 0
        _out_sel_count = 40
        _FSPICS0_OUT_IDX, _FSPICS2_OUT_IDX = -1, -1

    # Serializes internals scans: the 100 ms poll thread, the gpio-dir
    # callback, and (in grading mode) the run_to park callback all diff
    # against the same SignalRouter/_pull_state mirrors.
    _internals_refresh_lock = threading.Lock()

    def _refresh_signal_routing() -> None:
        """Scan `gpio_out_sel[]` and reconcile the SignalRouter.

        Emits `gpio_routing` for every routing that changed since the
        last scan and `gpio_routing_clear` for routings that disappeared,
        so the frontend's mirror stays in lock-step without re-sending
        the whole table.  Idempotent: a scan with no changes emits no
        events. The mirror stores REAL (per-machine) signal ids; only the
        emitted events are translated to the classic namespace.

        Called every 100 ms from the LEDC poll thread.  Also called
        eagerly from the 0x5000 LEDC duty callback so the first duty
        write after `ledcAttachPin` doesn't race the periodic poll.
        """
        try:
            out_sel_ptr = lib.qemu_picsimlab_get_internals(2)
            if not out_sel_ptr:
                return
            out_sel = (ctypes.c_uint32 * _out_sel_count).from_address(out_sel_ptr)
            snapshot: dict[int, int] = {}
            for gpio_pin in range(_out_sel_count):
                signal_id = int(out_sel[gpio_pin]) & 0xFF
                # Signals outside the LEDC window are sources velxio doesn't
                # model yet; include only what the firmware actively routed
                # so future peripherals can opt in without code changes here.
                if _ledc_sig_base <= signal_id <= _ledc_sig_last:
                    snapshot[gpio_pin] = signal_id
            with _internals_refresh_lock:
                changed, cleared = _signal_router.replace_snapshot(snapshot)
                for gpio_pin, signal_id in changed:
                    _emit({'type': 'gpio_routing',
                           'gpio': gpio_pin,
                           'signal_id': signal_id + _ledc_sig_emit_delta})
                for gpio_pin in cleared:
                    _emit_routing_clear(gpio_pin)
        except Exception:
            pass

    # GPIO pull-up / pull-down state, keyed by GPIO number → 0=none 1=up 2=down.
    # Diff-based like the SignalRouter snapshot so we only emit real changes.
    _pull_state: dict[int, int] = {}

    def _refresh_pin_pulls() -> None:
        """Scan IO_MUX FUN_WPU/FUN_WPD bits and emit `gpio_pull` on change.

        The ESP32's internal pull resistors are configured per pad in the
        IO_MUX register: FUN_WPU (bit 8) enables the pull-up, FUN_WPD
        (bit 7) the pull-down. The frontend needs this to model
        INPUT_PULLUP / INPUT_PULLDOWN — without it an input wired to a
        button-to-GND floats to 0 V in the SPICE solve and reads LOW even
        at idle, so the canonical active-low button never works. The
        `muxgpios[40]` array is exposed read-only via get_internals(3) and
        is indexed by GPIO number. Idempotent + diff-based; runs every
        100 ms from the LEDC poll thread (off the QEMU iothread, so the
        _emit here can't stall the guest the way _on_gpio_matrix would).
        """
        # RTC-capable GPIOs route their pull through the RTC_IO peripheral
        # (RTC pad RUE/RDE bits), not IO_MUX — so a button on GPIO4/15/etc.
        # with INPUT_PULLUP is invisible in muxgpios. Read both and let RTC win
        # for its pads. Map: GPIO -> (rtcio word index, RUE bit, RDE bit), from
        # the esp32 rtc_gpio_desc table (TOUCH_PADn / PDAC / XTAL_32K pads).
        rtc_map = {
            0: (0x98 >> 2, 27, 28), 2: (0x9c >> 2, 27, 28), 4: (0x94 >> 2, 27, 28),
            12: (0xa8 >> 2, 27, 28), 13: (0xa4 >> 2, 27, 28), 14: (0xac >> 2, 27, 28),
            15: (0xa0 >> 2, 27, 28), 25: (0x84 >> 2, 27, 28), 26: (0x88 >> 2, 27, 28),
            27: (0xb0 >> 2, 27, 28), 32: (0x8c >> 2, 22, 23), 33: (0x8c >> 2, 27, 28),
        }
        try:
            pulls: dict[int, int] = {}
            iomux_ptr = lib.qemu_picsimlab_get_internals(3)  # QEMU_INTERNAL_IOMUX_GPIOS
            if iomux_ptr:
                # The exposed array is indexed by GPIO and sized per chip:
                # classic muxgpios[40], S3 iomux regs[49] (GPIO0..48). A
                # fixed 40 here missed S3 GPIO40-48 pulls entirely.
                n_gpio = _GPIO_COUNT
                mux = (ctypes.c_uint32 * n_gpio).from_address(iomux_ptr)
                for gpio_pin in range(n_gpio):
                    reg = int(mux[gpio_pin])
                    pulls[gpio_pin] = 1 if (reg >> 8) & 1 else (2 if (reg >> 7) & 1 else 0)
            rtcio_ptr = lib.qemu_picsimlab_get_internals(10)  # QEMU_INTERNAL_RTCIO
            if rtcio_ptr:
                rtc = (ctypes.c_uint32 * 256).from_address(rtcio_ptr)
                for gpio_pin, (idx, ub, db) in rtc_map.items():
                    reg = int(rtc[idx])
                    rtc_pull = 1 if (reg >> ub) & 1 else (2 if (reg >> db) & 1 else 0)
                    if rtc_pull:
                        pulls[gpio_pin] = rtc_pull  # RTC pad pull is authoritative
            with _internals_refresh_lock:
                for gpio_pin, pull in pulls.items():
                    if _pull_state.get(gpio_pin, 0) != pull:
                        _pull_state[gpio_pin] = pull
                        _emit({'type': 'gpio_pull', 'pin': gpio_pin, 'pull': pull})
        except Exception:
            pass

    # Last (duty, freq, pins) emitted per LEDC channel array index. Duty
    # writes, routing changes, parks and the live poll all re-read the same
    # peripheral state, so an unchanged re-read is dropped here: the frontend
    # treats every ledc_duty as an edge (the buzzer counts one as a tone
    # onset), the way the AVR path only reports OCR changes.
    _ledc_emitted: dict[int, tuple] = {}

    def _emit_routing_clear(gpio: int) -> None:
        """Report a GPIO leaving its LEDC signal. The frontend ends the pin's
        PWM at this instant (`ledcDetachPin` is a matrix write only; the duty
        written after it reaches no pin), and a later re-attach must re-emit
        its duty even when (duty, freq, pins) match the last emit."""
        for arr_ch in [ch for ch, key in _ledc_emitted.items() if gpio in key[2]]:
            del _ledc_emitted[arr_ch]
        event = {'type': 'gpio_routing_clear', 'gpio': gpio}
        if grading:
            event['t_ns'] = _grading_now_ns()
        _emit(event)

    def _s3_timer_freq_hz(freq_ptr: int, timer: int) -> int:
        """The S3 reuses QEMU's C3 LEDC model, which derives every timer's
        frequency from the global slow clock and ignores the timer's TICK_SEL
        bit. IDF v4.4's LEDC_AUTO_CLK tries the 1 MHz REF_TICK first and
        keeps it whenever freq × 2^resolution ≤ 1 MHz (a tone under ~976 Hz
        at 10 bits), so the model reports such a timer 80× too fast.
        Recompute from the timer's own CONF register, which the model stores
        right after freq[] (Esp32C3LEDCState, hw/misc/esp32c3_ledc.h)."""
        conf = int((ctypes.c_uint32 * 4).from_address(freq_ptr + 4 * 4)[timer])
        if not (conf >> 24) & 1:  # TICK_SEL clear: slow clock, model is right
            return int((ctypes.c_uint32 * 4).from_address(freq_ptr)[timer])
        duty_res = conf & 0xF
        div = (conf >> 4) & 0x3FFFF
        if duty_res == 0 or div == 0:
            return 0
        return int(1_000_000 / ((div / 256.0) * (1 << duty_res)))

    def _emit_ledc_channel(arr_ch: int, parked: bool) -> None:
        """Emit `ledc_duty` for one LEDC channel (duty %, timer frequency,
        and in grading mode the virtual timestamp) when its effective output
        changed since the last emit.

        `parked` applies the channel's SIG_OUT_EN / IDLE_LV bits: `ledc_stop()`
        writes only CONF0, which raises no callback, so a stopped channel is
        picked up at the next park. A duty write is reported as-is because
        `ledc_channel_config` writes the duty before it enables the output.
        """
        pins = _signal_router.pins_for_signal(_ledc_sig_base + arr_ch)
        if not pins:
            return
        duty_ptr = lib.qemu_picsimlab_get_internals(6)  # LEDC_CHANNEL_DUTY
        conf_ptr = lib.qemu_picsimlab_get_internals(4)  # LEDC_CHANNEL_CONF
        freq_ptr = lib.qemu_picsimlab_get_internals(5)  # LEDC_TIMER_FREQ
        if not (duty_ptr and conf_ptr and freq_ptr):
            return
        conf = int((ctypes.c_uint32 * 16).from_address(conf_ptr)[arr_ch])
        # CONF0: TIMER_SEL [1:0], SIG_OUT_EN [2], IDLE_LV [3]. Classic-ESP32
        # low-speed channels (array index 8+) select from the low-speed timers.
        timer = (conf & 0x3) + (4 if arr_ch >= 8 else 0)
        if 's3' in machine:
            freq_hz = _s3_timer_freq_hz(freq_ptr, timer)
        else:
            freq_hz = int((ctypes.c_uint32 * 8).from_address(freq_ptr)[timer])
        duty_pct = float((ctypes.c_float * 16).from_address(duty_ptr)[arr_ch])
        duty_pct = min(100.0, max(0.0, duty_pct))
        if parked and not (conf >> 2) & 1:
            duty_pct = 100.0 if (conf >> 3) & 1 else 0.0
        key = (round(duty_pct, 2), freq_hz, pins)
        if _ledc_emitted.get(arr_ch) == key:
            return
        _ledc_emitted[arr_ch] = key
        event = {'type': 'ledc_duty',
                 'channel': arr_ch + _ledc_emit_channel_offset,
                 'duty_pct': key[0],
                 'freq_hz': freq_hz}
        if grading:
            event['t_ns'] = _grading_now_ns()
        _emit(event)

    # Sensor state: gpio_pin → {type, properties..., saw_low, responding}
    _sensors: dict[int, dict] = {}
    _sensors_lock = threading.Lock()
    _gpio_owners = GpioOwners()

    def _claim_sensor_gpios(gpio: int, sensor_data: dict) -> None:
        label = f"{sensor_data['type']}@{gpio}"
        try:
            _gpio_owners.claim(label, sensor_gpios(sensor_data['type'], gpio, sensor_data))
        except ValueError as exc:
            _fatal(f'sensor_attach: {exc}')
        sensor_data['owner'] = label

    # ── Generic sync-handler registry ────────────────────────────────────────
    # Each entry implements step() -> bool.  step() is called once per
    # GPIO_IN read sync (every digitalRead() / pulseIn() iteration in firmware).
    # Returning True signals completion; the dispatcher removes the handler.
    # All mutations happen exclusively on the QEMU thread — no locks needed.
    #
    # To add a new GPIO-timed sensor:
    #   1. Write a class with a step() -> bool method
    #   2. Append an instance to _sync_handlers from _on_pin_change or _on_dir_change
    #   3. No changes to the dispatcher are needed
    _sync_handlers: list = []

    def _dht22_build_payload(temperature: float, humidity: float) -> list[int]:
        """Build 5-byte DHT22 data payload: [hum_H, hum_L, temp_H, temp_L, checksum]."""
        hum = round(humidity * 10)
        tmp = round(temperature * 10)
        h_H = (hum >> 8) & 0xFF
        h_L = hum & 0xFF
        raw_t = ((-tmp) & 0x7FFF) | 0x8000 if tmp < 0 else tmp & 0x7FFF
        t_H = (raw_t >> 8) & 0xFF
        t_L = raw_t & 0xFF
        chk = (h_H + h_L + t_H + t_L) & 0xFF
        return [h_H, h_L, t_H, t_L, chk]

    def _dht22_build_sync_phases(payload: list[int]) -> list[tuple[int, int]]:
        """Build list of (sync_count, pin_value) phase transitions for DHT22.

        Each entry means: after sync_count digitalRead() calls in this phase,
        drive the pin to pin_value and advance to the next phase.

        The Adafruit DHT library decodes bits by comparing
        highCycles > lowCycles — only RATIOS matter, not absolute values.
        We use the raw µs values as sync counts to preserve correct ratios.

        After the last data bit (40th bit HIGH→LOW), the firmware's
        expectPulse() loop ends — no more syncs will arrive.  So we do
        NOT add a trailing phase; cleanup happens immediately after the
        last phase transition fires.
        """
        phases: list[tuple[int, int]] = []
        # Preamble: LOW 80 syncs → drive HIGH
        phases.append((80, 1))
        # Preamble: HIGH 80 syncs → drive LOW
        phases.append((80, 0))
        # 40 data bits: LOW 50 syncs → HIGH, then HIGH (26 or 70) → LOW
        for byte_val in payload:
            for b in range(7, -1, -1):
                bit = (byte_val >> b) & 1
                phases.append((50, 1))              # LOW phase → drive HIGH
                phases.append((70 if bit else 26, 0))  # HIGH phase → drive LOW
        return phases

    class DHT22SyncHandler:
        """Drives the DHT22 waveform synchronously, one GPIO_IN read sync at a time.

        Uses phase-based counting: each phase defines how many syncs to wait before
        driving the pin to a new value.  The Adafruit DHT library decodes bits by
        comparing highCycles vs lowCycles — only RATIOS matter, so raw µs values used
        as sync counts preserve the correct bit decoding.
        """
        def __init__(self, gpio: int, slot: int, phases: list[tuple[int, int]]) -> None:
            self._gpio        = gpio
            self._slot        = slot
            self._phases      = phases
            self._phase_idx   = 0
            self._count       = 0
            self._total_syncs = 0

        def step(self) -> bool:
            """Advance one sync tick.  Returns True when the handler is done."""
            self._count += 1
            if self._phase_idx >= len(self._phases):
                return self._finish()
            target, pin_value = self._phases[self._phase_idx]
            if self._count >= target:
                lib.qemu_picsimlab_set_pin(self._slot, pin_value)
                self._total_syncs += self._count
                self._count       = 0
                self._phase_idx  += 1
                if self._phase_idx >= len(self._phases):
                    return self._finish()
            return False

        def _finish(self) -> bool:
            with _sensors_lock:
                sensor = _sensors.get(self._gpio)
                if sensor:
                    sensor['responding'] = False
            _log(f'DHT22 sync respond done gpio={self._gpio} '
                 f'total_syncs={self._total_syncs} phases={len(self._phases)}')
            _emit({'type': 'system', 'event': 'dht22_diag', 'gpio': self._gpio,
                   'status': 'ok', 'total_syncs': self._total_syncs})
            return True

    # ── 5. ctypes callbacks (called from QEMU thread) ─────────────────────────

    def _on_pin_change(slot: int, value: int) -> None:
        if _stopped.is_set():
            return
        gpio = int(_PINMAP[slot]) if 1 <= slot <= _GPIO_COUNT else slot
        _pin_changed(gpio, value)

    def _emit_gpio_change(event: dict) -> None:
        # Flush pending SPI bytes BEFORE announcing this pin change so the
        # frontend processes them under the pin state (e.g. the ILI9341 DC line)
        # that was in effect when they were sent. With CS events gated off for
        # pure-display sims, this — plus the buffer cap / timer — is what keeps
        # the SPI byte stream correctly ordered against the DC gpio_change on the
        # single WS channel (the per-CS flush used to do it).
        with _spi_buf_lock:
            _flush_spi_batch_locked()
        _emit(event)

    # Reports and watch_pins both run with the BQL held, so a newly watched
    # pin's level is never overtaken by its next change. The clock is looked
    # up per call: it is bound once QEMU is up.
    _gpio_reports = _GpioReports(_emit_gpio_change, watched_pins,
                                 (lambda: _grading_now_ns()) if grading else None)

    def _pin_changed(gpio: int, value: int) -> None:
        """A GPIO's output level changed — from the firmware writing it or from
        a peripheral signal (GPSPI2 CS) routed to it through the matrix."""
        _pin_state[gpio] = value & 1
        _gpio_reports.changed(gpio, value)

        # Dispatch to any custom-chip runtime that has a vx_pin_watch on this
        # GPIO. We're called from QEMU's GPIO state-change path which holds the
        # IO-thread lock, so the chip's callback can safely call vx_pin_write
        # (which goes back into picsimlab and requires the same lock).
        if _chip_pin_watch_runtimes:
            for rt in _chip_pin_watch_runtimes:
                try:
                    rt.notify_pin_change(gpio, value)
                except Exception as e:
                    _log(f'[custom-chip pin_watch] error: {e!r}')

        # ePaper SSD168x: track DC / CS / RST pin states for every slave.
        # CS rising re-arms the next byte; CS falling activates the slave.
        # RST falling clears the controller's RAM (active LOW).
        if _epaper_state:
            for st in _epaper_state.values():
                if gpio == st['dc_pin']:
                    st['dc_high'] = bool(value & 1)
                elif gpio == st['cs_pin']:
                    st['cs_low'] = (value & 1) == 0
                elif gpio == st['rst_pin']:
                    if (value & 1) == 0:
                        st['slave'].reset()

        spi_slave = _spi_slaves_by_cs.get(gpio)
        if spi_slave is not None:
            if value & 1:
                if _spi_active_slave[0] is spi_slave:
                    _spi_active_slave[0] = None
                spi_slave.spi_deselect()
            else:
                _spi_active_slave[0] = spi_slave

        with _sensors_lock:
            watcher = _pin_watchers.get(gpio)
            line = _lines.get(gpio)
            on_edge = _edge_watchers.get(gpio)
        if watcher is not None:
            watcher()
        if line is not None:
            line.pin_written(value)
        if on_edge is not None:
            # Inside the guest's GPIO write, BQL held and the clock running.
            on_edge(value == 1, int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL)))

        # Sensor protocol dispatch by type
        with _sensors_lock:
            sensor = _sensors.get(gpio)
        if sensor is None:
            return

        stype = sensor.get('type', '')

        if stype == 'dht22':
            # Record that the firmware drove the pin LOW (start signal).
            # The actual response is triggered from _on_dir_change when the
            # firmware switches the pin to INPUT mode.
            if value == 0 and not sensor.get('responding', False):
                sensor['saw_low'] = True

    def _on_dir_change(slot: int, direction: int) -> None:
        if _stopped.is_set():
            return

        # ── GPIO_IN read sync (slot == -1, direction == -1) ──────────────
        # Every digitalRead() in the firmware triggers this sync.  We use
        # it to drive DHT22 pin transitions synchronously on the QEMU
        # thread, perfectly synchronized with the firmware's expectPulse()
        # loop iterations.
        if slot == -1:
            if direction == -1:
                # GPIO_IN read sync — advance all active sync handlers.
                # step() returns True when done; list-comp removes finished handlers.
                if _sync_handlers:
                    _sync_handlers[:] = [h for h in _sync_handlers if not h.step()]
                return  # always return for GPIO_IN syncs (fast path)
            marker = direction & 0xF000
            if marker == 0x5000:  # LEDC duty write (esp32_ledc.c / esp32c3_ledc.c)
                # Refresh the GPIO Matrix snapshot first so any routing the
                # matrix callback missed reaches the frontend before the duty.
                _refresh_signal_routing()
                _emit_ledc_channel((direction >> 8) & 0x0F, parked=False)
            return

        # ── DHT22: track direction changes + trigger sync response ───────
        if slot >= 1:
            gpio = int(_PINMAP[slot]) if slot <= _GPIO_COUNT else slot
            _pin_dir[gpio] = direction & 1
            with _sensors_lock:
                sensor = _sensors.get(gpio)
                watcher = _pin_watchers.get(gpio)
                line = _lines.get(gpio)
            if watcher is not None:
                watcher()
            if line is not None:
                line.dir_changed()
            if sensor is not None and sensor.get('type') == 'dht22':
                if direction == 1:
                    # OUTPUT mode — record timestamp for diagnostics
                    sensor['dir_out_ns'] = time.perf_counter_ns()
                elif direction == 0:
                    # INPUT mode — trigger DHT22 sync-based response
                    if sensor.get('saw_low', False) and not sensor.get('responding', False):
                        sensor['saw_low'] = False
                        sensor['responding'] = True

                        # Build the response waveform phases
                        temp = sensor.get('temperature', 25.0)
                        hum = sensor.get('humidity', 50.0)
                        payload = _dht22_build_payload(temp, hum)
                        phases = _dht22_build_sync_phases(payload)

                        # Drive pin LOW synchronously — firmware sees LOW
                        # at its first digitalRead() in expectPulse().
                        lib.qemu_picsimlab_set_pin(slot, 0)

                        # Arm the sync-based response state machine
                        _sync_handlers.append(DHT22SyncHandler(gpio, slot, phases))
                        _log(f'DHT22 sync armed gpio={gpio} '
                             f'temp={temp} hum={hum} '
                             f'phases={len(phases)} payload={payload}')
        gpio = int(_PINMAP[slot]) if 1 <= slot <= _GPIO_COUNT else slot
        if grading:
            _emit({'type': 'gpio_dir', 'pin': gpio, 'dir': direction, 't_ns': _grading_now_ns()})
        else:
            _emit({'type': 'gpio_dir', 'pin': gpio, 'dir': direction})

    def _marker_filter(byte_val: int, t_ns) -> list:
        """UART0 bytes to pass on downstream, marker bytes removed.

        Bytes matching a marker prefix are held back until the match either
        completes or breaks (replayed in arrival order, each with its own
        original timestamp). The first complete match records app start and
        passes _MARKER_TEXT on in its place; one after a reboot is dropped.
        """
        if byte_val == _MARKER[_mk_len[0]]:
            _mk_buf.append((byte_val, t_ns))
            _mk_len[0] += 1
            if _mk_len[0] == len(_MARKER):
                marker_t_ns = _mk_buf[0][1]
                _mk_len[0] = 0
                if _app_start_ns[0] is not None:
                    _mk_buf.clear()
                    return []
                _app_start_ns[0] = marker_t_ns if grading else True
                _mk_buf.clear()
                for hook in _app_start_hooks:
                    hook(marker_t_ns if grading else int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL)))
                if _app_start_pending[0]:
                    # Inside the guest's UART write: park through the park
                    # timer, re-armed to fire immediately.
                    _timer_mod(_park_timer_buf, _grading_now_ns())
                text_t_ns = marker_t_ns - 1 if grading else None
                return [(b, text_t_ns) for b in _MARKER_TEXT]
            return []
        out = _mk_buf[:]
        _mk_buf.clear()
        _mk_len[0] = 0
        if byte_val == _MARKER[0]:
            _mk_buf.append((byte_val, t_ns))
            _mk_len[0] = 1
        else:
            out.append((byte_val, t_ns))
        return out

    def _on_uart_tx(uart_id: int, byte_val: int) -> None:
        if _stopped.is_set():
            return
        # Guest I/O context, BQL held — the virtual clock read here is the
        # exact instant the byte left the UART. (Cannot fire before the
        # grading machinery exists: -S holds the vCPUs until the first run_to.)
        t_ns = _grading_now_ns() if grading else None
        if uart_id == 0:
            passed = _marker_filter(byte_val, t_ns)
        else:
            passed = [(byte_val, t_ns)]
            for part_uart in list(_local_uarts):
                part_uart.firmware_byte(uart_id, byte_val)

        for out_byte, out_t_ns in passed:
            if grading:
                _emit({'type': 'uart_tx_t', 'uart': uart_id, 'byte': out_byte,
                       't_ns': out_t_ns})
            else:
                _emit({'type': 'uart_tx', 'uart': uart_id, 'byte': out_byte})
            # Dispatch to any custom-chip runtimes that declared a UART.
            # The chip's on_rx_byte callback runs synchronously in this thread.
            for rt in _chip_uart_runtimes:
                try:
                    rt.feed_uart_byte(out_byte)
                except Exception as e:
                    _log(f'[custom-chip uart_tx] error: {e!r}')
            # Crash / reboot detection on UART0 only
            if uart_id == 0:
                _uart0_buf.append(out_byte)
                if out_byte == ord('\n') or len(_uart0_buf) >= 512:
                    chunk = bytes(_uart0_buf)
                    _uart0_buf.clear()
                    if _CRASH_STR in chunk and not _crashed[0]:
                        _crashed[0] = True
                        _emit({'type': 'system', 'event': 'crash',
                               'reason': 'cache_error', 'reboot': _reboot_count[0]})
                    if _REBOOT_STR in chunk:
                        _crashed[0] = False
                        _reboot_count[0] += 1
                        _emit({'type': 'system', 'event': 'reboot',
                               'count': _reboot_count[0]})
                        # A normal boot never restarts before app start, so
                        # stop here instead of logging every crash loop until
                        # the backstop.
                        if _app_start_pending[0] and _app_start_ns[0] is None:
                            _rebooted_before_app_start[0] = True
                            _timer_mod(_park_timer_buf, _grading_now_ns())
                    # WiFi progress logging (only in debug — helps diagnose prod issues)
                    if wifi_enabled:
                        line = chunk.decode('utf-8', errors='replace').strip()
                        if any(kw in line.lower() for kw in (
                            'wifi', 'connect', 'ip address', 'wl_connected',
                            'dhcp', 'sta_start', 'sta_got_ip', 'sta_disconnect',
                        )):
                            _log(f'[wifi-uart] {line}')

    def _on_rmt_event(channel: int, config0: int, value: int) -> None:
        if _stopped.is_set():
            return
        level0, dur0, level1, dur1 = _decode_rmt_item(value)
        _emit({'type': 'rmt_event', 'channel': channel, 'config0': config0,
               'value': value, 'level0': level0, 'dur0': dur0,
               'level1': level1, 'dur1': dur1})
        if channel not in _rmt_decoders:
            _rmt_decoders[channel] = _RmtDecoder(channel)
        pixels = _rmt_decoders[channel].feed(value)
        if pixels:
            _emit({'type': 'ws2812_update', 'channel': channel, 'pixels': pixels})

    def _on_gpio_matrix(gpio: int, signal_id: int) -> None:
        """Synchronous GPIO Matrix routing event from libqemu 1.1.0+.

        Fires on QEMU's iothread, hundreds of times during early boot
        (bootloader + IDF init configure every GPIO Matrix slot), so it must
        never raise. _emit() only queues (the writer thread owns the pipe), so
        the routing is emitted right here: `ledc_channel_config` writes the
        duty before it connects the pin, and the duty is only reported for a
        routed pin, so the connect is what makes the first duty of a channel
        reach the frontend — at its own instant rather than the next poll or
        park. `gpio` is the FUNCn_OUT_SEL register index, which is the GPIO
        number (see the layout note above _refresh_signal_routing).
        """
        if _stopped.is_set():
            return
        try:
            sid_lo = signal_id & 0xFF
            with _sensors_lock:
                watcher = _pin_watchers.get(gpio)
            if watcher is not None:
                watcher()
            with _internals_refresh_lock:
                if signal_id == 0x100:
                    if _signal_router.signal_for_gpio(gpio) is None:
                        return
                    _signal_router.clear_routing(gpio)
                    _emit_routing_clear(gpio)
                elif _ledc_sig_base <= sid_lo <= _ledc_sig_last:
                    if _signal_router.signal_for_gpio(gpio) == sid_lo:
                        return
                    _signal_router.update_routing(gpio, sid_lo)
                    _emit({'type': 'gpio_routing',
                           'gpio': gpio,
                           'signal_id': sid_lo + _ledc_sig_emit_delta})
                    _emit_ledc_channel(sid_lo - _ledc_sig_base, parked=False)
                elif _FSPICS0_OUT_IDX <= signal_id <= _FSPICS2_OUT_IDX:
                    _fspics_gpio[signal_id - _FSPICS0_OUT_IDX] = gpio
                # Other signal_id values fall outside what the frontend
                # SignalRouter currently cares about; future peripherals
                # extend the range above.
                if signal_id == 0x100:
                    for lane in [l for l, g in _fspics_gpio.items() if g == gpio]:
                        del _fspics_gpio[lane]
        except Exception:
            # Iothread callback — never raise.
            pass

    # ── Per-slave I2C event counter (for logging) ─────────────────────────────
    _i2c_event_seq: dict = {}   # addr → event count

    _I2C_OP_NAME = {0x00: 'START_RECV', 0x01: 'START_SEND', 0x02: 'START_ASYNC',
                    0x03: 'FINISH',    0x04: 'NACK',
                    0x05: 'WRITE',     0x06: 'READ'}
    _MPU_REG_NAME = {
        0x19: 'SMPRT_DIV', 0x1A: 'CONFIG', 0x1B: 'GYRO_CFG', 0x1C: 'ACCEL_CFG',
        0x3B: 'AX_H', 0x3C: 'AX_L', 0x3D: 'AY_H', 0x3E: 'AY_L',
        0x3F: 'AZ_H', 0x40: 'AZ_L', 0x41: 'T_H',  0x42: 'T_L',
        0x43: 'GX_H', 0x44: 'GX_L', 0x45: 'GY_H', 0x46: 'GY_L',
        0x47: 'GZ_H', 0x48: 'GZ_L',
        0x6B: 'PWR_MGMT1', 0x68: 'SIG_RST', 0x75: 'WHO_AM_I',
    }

    def _on_i2c_event(bus_id: int, addr: int, event: int) -> int:
        """Synchronous — must return immediately; called from QEMU thread."""
        slave = _i2c_slaves.get(addr)
        op    = event & 0xFF
        data  = (event >> 8) & 0xFF
        op_name = _I2C_OP_NAME.get(op, f'0x{op:02x}')

        pins = getattr(slave, '_embedgym_i2c_pins', None)
        if pins is not None:
            in_ptr = lib.qemu_picsimlab_get_internals(1)
            out_ptr = lib.qemu_picsimlab_get_internals(2)
            connected = bool(in_ptr and out_ptr) and i2c_pins_match(
                machine, bus_id, *pins,
                (ctypes.c_uint32 * 256).from_address(in_ptr),
                (ctypes.c_uint32 * _out_sel_count).from_address(out_ptr))
            if not connected:
                return 0xff if op == 0x06 else 1

        if slave is not None:
            try:
                result = slave.handle_event(event)
            except ValueError as exc:
                # A slave model rejecting a write (bme280 read-only register,
                # bad reset word): report it and NACK rather than let the
                # ctypes layer swallow the traceback.
                _log(f'I2C addr=0x{addr:02x}: {exc}')
                _emit({'type': 'error', 'message': f'i2c 0x{addr:02x}: {exc}', 'rejected': True})
                return 1
            if grading:
                # Grading reads neither the log line nor the trace below, and
                # a polling firmware makes ~10^5 I2C events per virtual second.
                return result
            reg_ptr = getattr(slave, 'reg_ptr', 0)

            # Build descriptive annotation
            if op in (0x00, 0x01):   # START_RECV / START_SEND
                note = f'→ reg_ptr=0x{reg_ptr:02x}'
            elif op == 0x06:  # READ byte (actual data delivery to firmware)
                reg_nm = _MPU_REG_NAME.get((reg_ptr - 1) & 0xFF, f'0x{(reg_ptr-1)&0xFF:02x}')
                note = f'→ {reg_nm}=0x{result:02x}'
            elif op == 0x05:  # WRITE byte
                note = f'byte=0x{data:02x} → reg_ptr=0x{reg_ptr:02x}'
            else:
                note = ''

            slave_type_name = type(slave).__name__
            if slave_type_name == 'MPU6050Slave':
                seq = _i2c_event_seq
                n   = seq[addr] = seq.get(addr, 0) + 1
                _log(f'I2C #{n:03d} bus={bus_id} addr=0x{addr:02x} {op_name} {note}')
            elif slave_type_name != 'I2CWriteSink':
                # I2CWriteSink fires per-byte for display drivers (SSD1306,
                # PCF8574). A 1024-byte writevto (oled.show()) generates
                # ~1025 events. Logging each one + emitting a WS message
                # blocks the QEMU thread long enough that the firmware's
                # ESP-IDF I2C ISR re-enters and trips IWDT on the SECOND
                # consecutive show() call. Skip the verbose per-event log
                # and WS trace for write-only sinks — the user-visible
                # OLED render is what matters, not byte-level tracing.
                _log(f'I2C bus={bus_id} addr=0x{addr:02x} event=0x{event:04x} '
                     f'op={op_name} result=0x{result:02x} slave={slave_type_name}')
            # Emit trace event to WebSocket so JS test can observe I2C traffic.
            # Skip for I2CWriteSink (display data dumps) — see comment above.
            if not _stopped.is_set() and slave_type_name != 'I2CWriteSink':
                _emit({'type': 'i2c_trace', 'bus': bus_id, 'addr': addr,
                       'event': event, 'op': op_name, 'result': result,
                       'reg_ptr': reg_ptr})
            return result

        _log(f'I2C bus={bus_id} addr=0x{addr:02x} event=0x{event:04x} op={op_name} '
             f'NO_SLAVE registered={list(_i2c_slaves.keys())}')
        resp = _i2c_responses.get(addr, 0)
        if not _stopped.is_set():
            _emit({'type': 'i2c_event', 'bus': bus_id, 'addr': addr,
                   'event': event, 'response': resp})

        # NACK on START_SEND / START_RECV when no slave responds. Real
        # I²C hardware NACKs by leaving SDA high during the ack slot;
        # the picsimlab_i2c bridge has been claiming every address and
        # returning ACK by default, which fooled drivers (notably the
        # esp32-camera SCCB auto-probe — it kept thinking 0x21 was a
        # valid OV7725 sensor and never advanced to 0x30 / OV2640).
        # Returning non-zero from the I2CSlave.event callback is the
        # QEMU convention for "I don't recognise this address".
        # An explicit override via _i2c_responses still wins so test
        # harnesses that register a fake response keep working.
        if op in (0x00, 0x01) and resp == 0 and addr not in _i2c_responses:
            return 1
        return resp

    # SPI byte batching — emitting one WS message per byte saturates the
    # uvicorn → frontend pipe and caps tft.drawRGBBitmap at < 1 fps even
    # for tiny previews. Buffer the MOSI bytes here and flush as a single
    # base64-encoded `spi_batch` message when:
    #   1. CS goes HIGH (transaction ended) — only fires when the firmware
    #      uses the SPI peripheral's hardware CS line. If CS is bit-banged
    #      via digitalWrite (the default for many Adafruit-style drivers
    #      on ESP32), this trigger never fires and we fall back to (2)+(3).
    #   2. Buffer crosses _SPI_BATCH_FLUSH_AT bytes (safety cap for big
    #      transactions).
    #   3. _spi_flush_timer fires every _SPI_BATCH_PERIOD_MS regardless —
    #      catches the GPIO-CS case so partial batches don't sit in the
    #      buffer forever between transactions. Without this, after a few
    #      drawRGBBitmap calls the firmware advances faster than the
    #      buffer fills, and frames stop appearing on the screen.
    # MISO is still returned synchronously per byte from _spi_response[0]
    # because the QEMU master writes can't wait. Frontend Esp32Bridge
    # unpacks the batch and replays each byte through onSpiByte.
    _spi_byte_buf       = bytearray()
    _spi_buf_lock       = threading.Lock()
    _SPI_BATCH_FLUSH_AT = 4096
    _SPI_BATCH_PERIOD_S = 0.05   # 50 ms → 20 fps cadence ceiling

    def _flush_spi_batch_locked():
        if _spi_byte_buf and not _stopped.is_set():
            b64 = base64.b64encode(bytes(_spi_byte_buf)).decode('ascii')
            _emit({'type': 'spi_batch', 'b64': b64})
            _spi_byte_buf.clear()

    def _sync_cs_events():
        """Tell QEMU whether to forward SPI chip-select toggles to us. Only
        ePaper / custom-chip / SPI-sensor slaves consume CS; pure-display sims
        (DC pin + batched data) do not, so turning CS off there removes ~9k
        C->Python crossings/sec for a TFT redraw. No-op on older libqemu builds
        without the symbol (CS events stay on, as before)."""
        try:
            lib.qemu_picsimlab_enable_spi_cs_events(
                1 if (_epaper_state or _chip_spi_runtimes or _spi_slaves_by_cs) else 0)
        except Exception:
            pass

    def _spi_flush_timer_loop():
        """Background thread: flushes any pending SPI bytes every
        _SPI_BATCH_PERIOD_S so partial transactions reach the frontend
        even when the firmware drives CS via GPIO and we never see a
        SPI peripheral CS-high event."""
        while not _stopped.is_set():
            _stopped.wait(_SPI_BATCH_PERIOD_S)
            if _stopped.is_set():
                break
            with _spi_buf_lock:
                _flush_spi_batch_locked()

    threading.Thread(
        target=_spi_flush_timer_loop, daemon=True,
        name='esp32-spi-batch-flush',
    ).start()

    def _on_spi_event(bus_id: int, event: int) -> int:
        """Synchronous — must return immediately; called from QEMU thread.

        Event encoding (picsimlab — see hw/ssi/picsimlab_spi.c and the CS irq
        handler in esp32_picsimlab.c):
            event = data << 8                                  → SPI byte transfer
                                                                 (op = low byte = 0x00,
                                                                  MOSI = high byte)
            event = ((((cs_idx & 3) << 1) | level) << 8) | 0x01 → CS line change
                                                                  (op = 0x01,
                                                                   ignored by chips
                                                                   that drive their own
                                                                   CS via pin_watch)
        """
        # Custom-chip SPI runtimes get first dibs on byte transfers. The chip's
        # pre-armed buffer holds the next MISO byte; the runtime overwrites it
        # with the master's MOSI byte and advances. on_done fires when count is
        # reached.
        op   = event & 0xFF
        mosi = (event >> 8) & 0xFF
        spi_slave = _spi_active_slave[0]
        if spi_slave is not None and op == 0x00:
            try:
                return spi_slave.spi_transfer(mosi) & 0xFF
            except ValueError as exc:
                _log(f'SPI slave: {exc}')
                _emit({'type': 'error', 'message': f'spi: {exc}', 'rejected': True})
                return 0xFF
        if _chip_spi_runtimes and op == 0x00:
            for rt in _chip_spi_runtimes:
                try:
                    return rt.spi_transfer_byte(mosi) & 0xFF
                except Exception as e:
                    _log(f'[custom-chip spi_event] error: {e!r}')

        # ePaper SSD168x panels — feed every byte to the active slave (CS LOW).
        # ePaper is write-only on MOSI; the panel uses BUSY for status, so we
        # always respond 0xFF on MISO. Multiple panels on the same bus would
        # both receive the byte, but the user's wiring + CS gating decide
        # which slave's `cs_low` is True.
        if _epaper_state and op == 0x00:
            any_active = False
            for st in _epaper_state.values():
                if st['cs_low']:
                    any_active = True
                    try:
                        st['slave'].feed(mosi, st['dc_high'])
                    except Exception as e:
                        _log(f'[epaper spi_event] error: {e!r}')
            if any_active:
                return 0xFF
        # microSD — serve SD-over-SPI synchronously, returning the card's MISO
        # for this byte (the read path the firmware polls).
        if _sd_slave is not None and op == 0x00:
            try:
                return _sd_slave.transfer(mosi) & 0xFF
            except Exception as e:
                _log(f'[sd spi_event] error: {e!r}')
        resp = _spi_response[0]
        if _stopped.is_set():
            return resp
        # ── Batching path (replaces the per-byte _emit) ─────────────────
        if op == 0x00:
            # Byte transfer — append to buffer, flush if oversized.
            with _spi_buf_lock:
                _spi_byte_buf.append(mosi)
                if len(_spi_byte_buf) >= _SPI_BATCH_FLUSH_AT:
                    _flush_spi_batch_locked()
        else:
            # CS-line change. Flush any pending bytes from the previous
            # transaction so the frontend processes them before the
            # (rare) CS-state event itself. Then forward the CS event
            # via the legacy spi_event channel for chips that observe
            # CS state (e.g. ePaper, custom chips that subscribe to it).
            with _spi_buf_lock:
                _flush_spi_batch_locked()
            _emit({'type': 'spi_event', 'bus': bus_id, 'event': event, 'response': resp})
            # GPSPI2's hardware CS lands on whichever GPIO the matrix routed
            # FSPICS<lane>_OUT to, so it is a pin change like a bit-banged CS.
            lane  = (event >> 9) & 0x3
            level = (event >> 8) & 0x1
            gpio = _fspics_gpio.get(lane)
            if gpio is None:
                if lane not in _unrouted_cs_logged:
                    _unrouted_cs_logged.add(lane)
                    _log(f'SPI CS{lane} toggled but no GPIO routes FSPICS{lane}_OUT')
            else:
                _pin_changed(gpio, level)
        return resp

    def _on_spi_batch(bus_id: int, mosi_ptr, length: int) -> None:
        """Batched write-only SPI transfer — the whole MOSI buffer arrives in a
        single call instead of one picsimlab_spi_event per byte. libqemu only
        invokes this for rx==0 (MISO-ignored) transfers on the host SPI shim, so
        nothing is returned. Mirrors the per-byte _on_spi_event side effects in
        bulk: custom-chip runtimes first, then ePaper, then the spi_batch buffer.
        This is the path that removes ~150k C->Python crossings/frame for TFTs."""
        if length <= 0 or _stopped.is_set():
            return
        try:
            data = ctypes.string_at(mosi_ptr, length)
        except Exception:
            return
        spi_slave = _spi_active_slave[0]
        if spi_slave is not None:
            try:
                for mb in data:
                    spi_slave.spi_transfer(mb)
            except ValueError as exc:
                _log(f'SPI slave: {exc}')
                _emit({'type': 'error', 'message': f'spi: {exc}', 'rejected': True})
            return
        # Custom-chip SPI runtimes get first dibs (replay per byte; the chip's
        # MISO return is discarded because this transfer is write-only).
        if _chip_spi_runtimes:
            rt = _chip_spi_runtimes[0]
            for mb in data:
                try:
                    rt.spi_transfer_byte(mb)
                except Exception as e:
                    _log(f'[custom-chip spi_batch] error: {e!r}')
            return
        # ePaper SSD168x: feed each byte under the current DC to every active
        # slave (DC is constant for a write-only transaction).
        if _epaper_state:
            any_active = False
            for st in _epaper_state.values():
                if st['cs_low']:
                    any_active = True
                    slave = st['slave']
                    dc = st['dc_high']
                    for mb in data:
                        try:
                            slave.feed(mb, dc)
                        except Exception as e:
                            _log(f'[epaper spi_batch] error: {e!r}')
            if any_active:
                return
        # microSD — capture bulk write-only data (e.g. the 512-byte block sent
        # after CMD24). MISO is discarded on this path; the slave still advances.
        if _sd_slave is not None:
            try:
                for mb in data:
                    _sd_slave.feed(mb)
            except Exception as e:
                _log(f'[sd spi_batch] error: {e!r}')
            return
        # Fast path: bulk-append to the spi_batch buffer (same buffer/flush the
        # per-byte path uses, so frontend ordering is unchanged).
        with _spi_buf_lock:
            _spi_byte_buf.extend(data)
            if len(_spi_byte_buf) >= _SPI_BATCH_FLUSH_AT:
                _flush_spi_batch_locked()

    def _on_reject(message: bytes) -> None:
        text = message.decode()
        _log(f'rejected: {text}')
        _emit({'type': 'error', 'message': text, 'rejected': True})

    # ctypes gives a callback on a thread Python did not create (the vCPU
    # thread) a fresh Python thread state per call and frees it on return,
    # which costs more than most callbacks' own work. One PyGILState_Ensure
    # left unreleased keeps the thread's state for its lifetime.
    _thread_state = threading.local()

    def _keeps_thread_state(callback):
        def wrapper(*args):
            if not hasattr(_thread_state, 'kept'):
                _thread_state.kept = True
                ctypes.pythonapi.PyGILState_Ensure()
            return callback(*args)
        return wrapper

    # Keep callback struct alive (prevent GC from freeing ctypes closures)
    _cbs_ref = _CallbacksT(
        picsimlab_write_pin      = _WRITE_PIN(_keeps_thread_state(_on_pin_change)),
        picsimlab_dir_pin        = _DIR_PIN(_keeps_thread_state(_on_dir_change)),
        picsimlab_i2c_event      = _I2C_EVENT(_keeps_thread_state(_on_i2c_event)),
        picsimlab_spi_event      = _SPI_EVENT(_keeps_thread_state(_on_spi_event)),
        picsimlab_uart_tx_event  = _UART_TX(_keeps_thread_state(_on_uart_tx)),
        pinmap                   = ctypes.cast(_PINMAP, ctypes.c_void_p).value,
        picsimlab_rmt_event      = _RMT_EVENT(_keeps_thread_state(_on_rmt_event)),
        picsimlab_gpio_matrix_cb = _GPIO_MATRIX_CB(_keeps_thread_state(_on_gpio_matrix)),
        picsimlab_spi_event_batch = _SPI_BATCH(_keeps_thread_state(_on_spi_batch)),
        picsimlab_reject_event   = _REJECT(_keeps_thread_state(_on_reject)),
    )
    lib.qemu_picsimlab_register_callbacks(ctypes.byref(_cbs_ref))
    # Log whether the new symbol is present in this libqemu build.
    # Older binaries (pre-1.1.0) silently fall back to the 100 ms
    # poll path; the WS event shape is identical either way.
    try:
        if hasattr(lib, 'picsimlab_gpio_matrix_cb'):
            _log('[gpio-matrix] libqemu 1.1.0+ detected; callback path active '
                 '(poll thread runs as a safety net during burn-in)')
        else:
            _log('[gpio-matrix] libqemu <1.1.0; using poll path only')
    except Exception:
        pass

    # ── 6. QEMU thread ────────────────────────────────────────────────────────

    def _qemu_thread() -> None:
        try:
            lib.qemu_init(argc, argv, None)
        except Exception as exc:
            _emit({'type': 'error', 'message': f'qemu_init failed: {exc}'})
        finally:
            _init_done.set()
        # Wait for initial sensors to be pre-registered before executing firmware.
        # This prevents race conditions where the firmware tries to read a sensor
        # (e.g. DHT22 pulseIn) before the sensor handler is registered.
        _sensors_ready.wait(timeout=5.0)
        lib.qemu_main_loop()

    # With -nographic, qemu_init registers the stdio mux chardev which reads
    # from fd 0.  If we leave fd 0 as the JSON-command pipe from the parent,
    # QEMU's mux will consume those bytes and forward them to UART0 RX,
    # corrupting user-sent serial data.  Redirect fd 0 to /dev/null before
    # qemu_init runs so the mux gets EOF and leaves our command pipe alone.
    _nul = os.open(os.devnull, os.O_RDONLY)
    os.dup2(_nul, 0)
    os.close(_nul)

    # Also redirect fd 1 (stdout) to /dev/null so QEMU's -nographic UART mux
    # doesn't write raw UART bytes onto our JSON event pipe.  Without this:
    #   1. Raw UART bytes prefix each JSON line, corrupting the protocol.
    #   2. On a busy host the pipe fills up, causing _on_uart_tx (called
    #      synchronously from qemu_main_loop) to block inside sys.stdout.flush(),
    #      which stalls qemu_main_loop() and prevents QEMU_CLOCK_REALTIME timers
    #      (including Esp32_WLAN_beacon_timer) from firing → WiFi never connects.
    # Save the real pipe fd and rebind sys.stdout so _emit() keeps working.
    import io as _io
    _orig_stdout_fd = os.dup(1)
    _nul_w = os.open(os.devnull, os.O_WRONLY)
    os.dup2(_nul_w, 1)
    os.close(_nul_w)
    sys.stdout = _io.TextIOWrapper(
        _io.FileIO(_orig_stdout_fd, mode='w', closefd=True),
        line_buffering=True,
        write_through=True,
    )

    qemu_t = threading.Thread(target=_qemu_thread, daemon=True, name=f'qemu-{machine}')
    qemu_t.start()

    if not _init_done.wait(timeout=30.0):
        _emit({'type': 'error', 'message': 'qemu_init timed out after 30 s'})
        os._exit(1)

    # ── 6.2 Grading-mode run-to-virtual-time machinery ───────────────────────
    # A QEMU virtual-clock timer parks the guest at an exact virtual deadline:
    # run_to arms the timer and resumes the vCPUs (qmp_cont); the timer
    # callback stops the vCPUs (qmp_stop — the virtual clock freezes with
    # them). Once the VM has stopped, a VM state handler scans the peripheral
    # internals so routing/pull/LEDC state at the parked instant is already
    # on the wire, and emits run_stopped. Everything rides the single
    # ordered stdout pipe, so by the time the harness sees run_stopped every
    # guest event with t <= deadline has been delivered.
    _grading_run_to = None
    _grading_run_to_app_start = None
    _grading_now_ns = None
    # Virtual ns of the last park we reported. While parked, the worker's
    # drives and a repeat run_to for an already-reached time use it as the
    # current time.
    _last_park_ns = [0]

    # QEMU virtual-clock timers, shared by the grading park timer and the
    # part models.
    _clock_get_ns = lib.qemu_clock_get_ns
    _clock_get_ns.restype = ctypes.c_int64
    _clock_get_ns.argtypes = [ctypes.c_int]
    _QEMU_CLOCK_VIRTUAL = 1
    _SCALE_NS = 1
    _TIMER_CB = ctypes.CFUNCTYPE(None, ctypes.c_void_p)
    _timer_init_full = lib.timer_init_full
    _timer_init_full.restype = None
    _timer_init_full.argtypes = [
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
        ctypes.c_int, _TIMER_CB, ctypes.c_void_p,
    ]
    _timer_mod = lib.timer_mod
    _timer_mod.restype = None
    _timer_mod.argtypes = [ctypes.c_void_p, ctypes.c_int64]
    _timer_del = lib.timer_del
    _timer_del.restype = None
    _timer_del.argtypes = [ctypes.c_void_p]

    def _new_virtual_timer(cb) -> ctypes.Array:
        """A main-loop QEMUTimer on the virtual clock; `cb` is a _TIMER_CB the
        caller keeps referenced for the timer's lifetime. QEMUTimer is ~48
        bytes; over-allocate so struct growth in a future libqemu can't
        corrupt the heap. timer_list_group=NULL selects the main-loop list."""
        buf = ctypes.create_string_buffer(256)
        _timer_init_full(buf, None, _QEMU_CLOCK_VIRTUAL, _SCALE_NS, 0, cb, None)
        return buf

    def _with_iothread_lock(fn) -> None:
        """Command-loop thread: timer_mod/timer_del touch the main-loop timer
        list, so take the BQL like run_to does."""
        if _lock_iothread:
            _lock_iothread(b'esp32_worker.py:timer', 0)
        try:
            fn()
        finally:
            if _unlock_iothread:
                _unlock_iothread()

    # ── DS3231 RTC ──────────────────────────────────────────────────────────
    # The slave ticks on the virtual clock. A `set epoch` drive arrives while
    # parked in grading mode, and the clock read then overshoots the park by
    # ~1 ms, so the set is timed from the park the harness was told about.
    def _rtc_now_seconds() -> float:
        return int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL)) / 1e9

    def _rtc_set_epoch(slave, epoch: float) -> None:
        now_ns = _last_park_ns[0] if grading else int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL))
        slave.set_epoch(epoch, at_seconds=now_ns / 1e9)
        _log(f'rtc epoch={epoch} at {now_ns / 1e6:.3f} ms')

    # ── Local part models (embedgym_parts/registry.py) ───────────────────────────────
    # _LocalHost is the registry's Host for the part on one sensor pin: an I2C
    # model sits in _i2c_slaves, an SPI model behind its CS GPIO. A model's
    # timer ticks on the virtual clock, a pin it watches reaches it from the
    # GPIO callbacks through _pin_watchers, and a ValueError raised there is
    # the firmware's fault. A model reads a pin as driven only while the
    # firmware drives it as a plain GPIO output; QEMU models no pulls.
    # Attach, update and detach run with the BQL held, or before the firmware
    # runs. A frontend drive takes effect at the park the harness was told
    # about: the clock overshoots it by ~1 ms in grading mode.
    def _firmware_gpio_output(gpio: int) -> bool | None:
        out_ptr = lib.qemu_picsimlab_get_internals(2)
        if not out_ptr:
            raise RuntimeError('the GPIO matrix is not readable')
        out_sel = (ctypes.c_uint32 * _out_sel_count).from_address(out_ptr)
        if (out_sel[gpio] & 0x1FF) != 0x100 or _pin_dir.get(gpio) != 1:
            return None
        return _pin_state.get(gpio, 0) == 1

    def _watch_pins(sensor_data: dict, gpios: list[int], watcher: Callable[[], None]) -> None:
        for gpio in gpios:
            _pin_watchers[gpio] = watcher
        sensor_data['watched_gpios'] = gpios

    def _unwatch_pins(sensor: dict) -> None:
        with _sensors_lock:
            for gpio in sensor['watched_gpios']:
                del _pin_watchers[gpio]

    def _local_rejected(sensor_type: str, exc: ValueError) -> None:
        _log(f'{sensor_type}: {exc}')
        _emit({'type': 'error', 'message': f'{sensor_type}: {exc}', 'rejected': True})

    class _LocalTimer:
        def __init__(self, sensor_type: str, tick: Callable[[int], None]) -> None:
            @_TIMER_CB
            def fire(_opaque) -> None:
                try:
                    tick(int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL)))
                except ValueError as exc:
                    _local_rejected(sensor_type, exc)

            self.callback = fire  # referenced for the timer's lifetime
            self.buf = _new_virtual_timer(fire)

        def arm(self, due_ns: int) -> None:
            _timer_mod(self.buf, due_ns)

        def stop(self) -> None:
            _timer_del(self.buf)

    class _EdgeQueue:
        """A part's future pin levels in a time-sorted list, walked by one
        virtual-clock timer that hands each due level to `land(t_ns, level)`."""

        def __init__(self, land: Callable[[int, int], None]) -> None:
            self.edges: list[tuple[int, int]] = []

            @_TIMER_CB
            def next_edge(_opaque) -> None:
                now_ns = int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL))
                while self.edges and self.edges[0][0] <= now_ns:
                    land(*self.edges.pop(0))
                if self.edges:
                    _timer_mod(self.buf, self.edges[0][0])

            self.callback = next_edge  # referenced for the timer's lifetime
            self.buf = _new_virtual_timer(next_edge)

        def push(self, t_ns: int, level: int) -> None:
            self.edges.append((t_ns, level))
            self.edges.sort(key=lambda e: e[0])
            _timer_mod(self.buf, self.edges[0][0])

        def stop(self) -> None:
            _timer_del(self.buf)

    class _LocalOutput:
        def __init__(self, gpio: int, high: bool) -> None:
            self.slot = gpio + 1
            self.queue = _EdgeQueue(lambda t_ns, level: lib.qemu_picsimlab_set_pin(self.slot, level))
            lib.qemu_picsimlab_set_pin(self.slot, 1 if high else 0)

        def drive(self, high: bool, at_ns: int) -> None:
            if at_ns <= int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL)):
                lib.qemu_picsimlab_set_pin(self.slot, 1 if high else 0)
            else:
                self.queue.push(at_ns, 1 if high else 0)

        def stop(self) -> None:
            self.queue.stop()

    class _LocalLine:
        """A part's DATA line: the wired-AND of the firmware's pin and the
        part's level, LOW while the firmware drives the pin LOW (open-drain
        pull or a plain output), else the part's level, whose idle HIGH stands
        in for the pull-up. Both master styles work — open-drain
        (`GPIO_MODE_INPUT_OUTPUT_OD`, every write raises _on_pin_change) and
        direction switching (the release is _on_dir_change → input). Each
        landing part edge rewrites GPIO_IN with the wired level.

        Two QEMU facts shape the GPIO_IN handling. (1) The GPIO write path calls
        _on_pin_change BEFORE it stores the firmware's OUT bit into GPIO_IN, so a
        set_pin from inside that callback is overwritten: when the firmware's
        write leaves GPIO_IN different from the wired level (an open-drain
        release while the part holds LOW), the correction is queued as an edge
        at `now` and lands one timer hop later, still well inside the ≥ 15 µs a
        master waits before sampling. (2) Switching the pin to input leaves the
        last driven level in GPIO_IN, so dir_changed rewrites it synchronously
        (nothing follows the callback there)."""

        def __init__(self, sensor_type: str, gpio: int, on_line: Callable[[bool, int], None]) -> None:
            self.type = sensor_type
            self.gpio = gpio
            self.on_line = on_line
            self.level = 1   # what the part drives; idle HIGH is the pull-up
            self.line = 1    # the wired level last fed to the model
            self.queue = _EdgeQueue(self._land)
            lib.qemu_picsimlab_set_pin(gpio + 1, 1)

        def _wired(self) -> int:
            if _pin_dir.get(self.gpio, 0) == 1 and _pin_state.get(self.gpio, 1) == 0:
                return 0
            return self.level

        def _feed(self, line: int, t_ns: int) -> None:
            if line == self.line:
                return
            self.line = line
            try:
                self.on_line(line == 1, t_ns)
            except ValueError as exc:
                _local_rejected(self.type, exc)

        def _land(self, t_ns: int, level: int) -> None:
            self.level = level
            line = self._wired()
            lib.qemu_picsimlab_set_pin(self.gpio + 1, line)
            self._feed(line, t_ns)

        def drive(self, low: bool, at_ns: int) -> None:
            self.queue.push(at_ns, 0 if low else 1)

        def pin_written(self, value: int) -> None:
            # The firmware wrote an output-enabled pin: LOW is a pull, HIGH is a
            # release (open-drain) or a push-pull HIGH, which the wired-AND treats
            # the same. QEMU stores `value` into GPIO_IN right after this returns.
            now_ns = int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL))
            line = 0 if value == 0 else self.level
            self._feed(line, now_ns)
            if line != value:
                self.queue.push(now_ns, self.level)

        def dir_changed(self) -> None:
            line = self._wired()
            lib.qemu_picsimlab_set_pin(self.gpio + 1, line)
            self._feed(line, int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL)))

        def stop(self) -> None:
            self.queue.stop()
            del _lines[self.gpio]

    class _LocalUart:
        """A embedgym_parts/registry.py part's TX and RX pins on the UARTs the GPIO matrix
        routes there. A firmware byte toward RX reaches the part 1 ns later,
        outside the UART's MMIO handler, where its framing reads back."""

        def __init__(self, sensor_type: str, tx_gpio, rx_gpio, on_byte: Callable[[int, dict], None]) -> None:
            if 's3' not in machine:
                raise ValueError(f'{sensor_type}: UART parts are modeled for the esp32s3 machine only')
            self.tx_gpio = tx_gpio
            self.rx_gpio = rx_gpio
            self.received: list[tuple[int, int]] = []  # (uart, byte)

            @_TIMER_CB
            def hand_over(_opaque) -> None:
                received, self.received = self.received, []
                try:
                    for uart, byte in received:
                        on_byte(byte, _uart_framing(uart))
                except ValueError as exc:
                    _local_rejected(sensor_type, exc)

            self.callback = hand_over  # referenced for the timer's lifetime
            self.buf = _new_virtual_timer(hand_over)
            _local_uarts.append(self)

        def receiver(self):
            uart = None if self.tx_gpio is None else _uart_listening_on(self.tx_gpio)
            return None if uart is None else _uart_framing(uart)

        def deliver(self, byte: int) -> None:
            lib.qemu_picsimlab_uart_receive(_uart_listening_on(self.tx_gpio), (ctypes.c_uint8 * 1)(byte), 1)

        def firmware_byte(self, uart: int, byte: int) -> None:
            """Inside UART `uart`'s TX (vCPU thread, BQL held)."""
            if self.rx_gpio is None or _uart_driving(self.rx_gpio) != uart:
                return
            if not self.received:
                _timer_mod(self.buf, int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL)) + 1)
            self.received.append((uart, byte))

        def stop(self) -> None:
            _local_uarts.remove(self)
            _timer_del(self.buf)

    class _LocalHost:
        def __init__(self, sensor_type: str, gpio: int, fields: dict) -> None:
            self.type = sensor_type
            self.pin = gpio
            self.fields = fields

        def now_ns(self) -> int:
            return int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL))

        def drive_ns(self) -> int:
            return _last_park_ns[0] if grading else self.now_ns()

        def timer(self, tick: Callable[[int], None]) -> _LocalTimer:
            return _LocalTimer(self.type, tick)

        def mcu_pin(self, gpio: int) -> tuple:
            return (_firmware_gpio_output(gpio), None)

        def set_level(self, gpio: int, high: bool) -> None:
            lib.qemu_picsimlab_set_pin(gpio + 1, 1 if high else 0)

        def watch(self, gpios: list[int], changed: Callable[[], None]) -> Callable[[], None]:
            def watcher() -> None:
                try:
                    changed()
                except ValueError as exc:
                    _local_rejected(self.type, exc)

            for gpio in gpios:
                _pin_watchers[gpio] = watcher

            def unwatch() -> None:
                for gpio in gpios:
                    del _pin_watchers[gpio]
            return unwatch

        def i2c_attach(self, addr: int, model) -> None:
            model._embedgym_i2c_pins = sensor_i2c_pins(self.fields)
            _i2c_slaves[addr] = model

        def i2c_move(self, old: int, new: int) -> None:
            model = _i2c_slaves[old]
            occupant = _i2c_slaves.get(new)
            if occupant is not None and occupant is not model:
                raise ValueError(f'{self.type}: address 0x{new:02x} is taken by {type(occupant).__name__}')
            del _i2c_slaves[old]
            _i2c_slaves[new] = model
            _log(f'{self.type} moved 0x{old:02x} -> 0x{new:02x}')

        def i2c_detach(self, addr: int) -> None:
            del _i2c_slaves[addr]

        def spi_attach(self, model) -> None:
            _spi_slaves_by_cs[self.pin] = model
            _sync_cs_events()

        def spi_detach(self) -> None:
            removed = _spi_slaves_by_cs.pop(self.pin)
            if _spi_active_slave[0] is removed:
                _spi_active_slave[0] = None
            _sync_cs_events()

        def connect_part_pins(self, model, fields: dict):
            canvas = _pin_drive_emitter(self.pin, _emit, _grading_now_ns if grading else None)
            return _McuPins(model, fields, self, canvas).unwatch

        def line(self, on_line: Callable[[bool, int], None]) -> _LocalLine:
            line = _LocalLine(self.type, self.pin, on_line)
            _lines[self.pin] = line
            return line

        def line_timing(self, sensor_type: str) -> dict:
            return {}

        def edges(self, on_edge: Callable[[bool, int], None]) -> Callable[[], None]:
            _edge_watchers[self.pin] = on_edge

            def unwatch() -> None:
                del _edge_watchers[self.pin]
            return unwatch

        def output(self, gpio: int, high: bool) -> _LocalOutput:
            return _LocalOutput(gpio, high)

        def uart(self, tx_gpio, rx_gpio, on_byte: Callable[[int, dict], None]) -> '_LocalUart':
            return _LocalUart(self.type, tx_gpio, rx_gpio, on_byte)

        def on_start(self, start: Callable[[int], None]) -> Callable[[], None]:
            """The time origin is app start; its hooks run on the vCPU thread, BQL held."""
            def run(t_ns: int) -> None:
                try:
                    start(t_ns)
                except ValueError as exc:
                    _local_rejected(self.type, exc)

            if _app_start_ns[0] is not None:
                run(self.drive_ns())
                return lambda: None
            _app_start_hooks.append(run)

            def cancel() -> None:
                if run in _app_start_hooks:
                    _app_start_hooks.remove(run)
            return cancel

        def warn(self, message: str) -> None:
            _log(message)

        def report(self, values: dict) -> None:
            event = {'type': 'part_state', 'pin': self.pin, 'values': values}
            if grading:
                event['t_ns'] = _grading_now_ns()
            _emit(event)

    def _local_attach(sensor_type: str, gpio: int, fields: dict) -> _LocalPart:
        return _LocalPart(sensor_type, fields, _LocalHost(sensor_type, gpio, fields))

    # ── UART parts ──────────────────────────────────────────────────────────
    # QEMU's UARTs sit on fixed pads, so which peripheral hears a part is read
    # from the GPIO matrix at each byte: the part's TX GPIO must be selected
    # as U1RXD_IN / U2RXD_IN for its bytes to land (UART0 is the console), and
    # its RX GPIO must carry U1TXD_OUT / U2TXD_OUT for the firmware's bytes to
    # reach it — unrouted, bytes are lost on the wire like hardware, and the
    # IO_MUX pads (GPIO17/18) bypass the matrix, so a circuit must not use
    # them. In the shipped library get_internals(1) is indexed by peripheral
    # signal and get_internals(2) by GPIO, with no S3 offset (measured: after
    # uart_set_pin(UART1, tx=5, rx=4), in_sel[15] == 0x84 and out_sel[5] == 15).
    UART_MATRIX_SIGNALS = {1: 15, 2: 18}   # esp32s3 gpio_sig_map.h: UnRXD_IN_IDX == UnTXD_OUT_IDX
    UART_IN_SEL_COUNT = 256
    UART_OUT_SEL_COUNT = 49
    # CONF0 keeps the framing the firmware wrote; QEMU's UART does not apply it.
    UART_BASES = {0: 0x60000000, 1: 0x60010000, 2: 0x6002E000}
    UART_CLKDIV = 0x14
    UART_CONF0 = 0x20
    UART_CLK_CONF = 0x78
    # Source clock by CLK_CONF.SCLK_SEL, as ESP-IDF's uart_ll_get_sclk_freq and QEMU assume.
    UART_SCLK_HZ = {0: 80_000_000, 1: 80_000_000, 2: 20_000_000, 3: 40_000_000}
    lib.cpu_physical_memory_rw.restype = None
    lib.cpu_physical_memory_rw.argtypes = [ctypes.c_uint64, ctypes.c_void_p, ctypes.c_uint64, ctypes.c_bool]

    def _uart_register(uart: int, offset: int) -> int:
        value = (ctypes.c_uint32 * 1)()
        lib.cpu_physical_memory_rw(UART_BASES[uart] + offset, value, 4, False)
        return int(value[0])

    def _uart_listening_on(tx_gpio: int):
        """UART whose RX input the GPIO matrix selects from the part's TX pin."""
        in_sel = (ctypes.c_uint32 * UART_IN_SEL_COUNT).from_address(
            lib.qemu_picsimlab_get_internals(1))
        for uart, sig in UART_MATRIX_SIGNALS.items():
            reg = int(in_sel[sig])
            if reg & 0x80 and (reg & 0x3F) == tx_gpio:   # SIG_IN_SEL set, IN_SEL = gpio
                return uart
        return None

    def _uart_driving(rx_gpio: int):
        """UART whose TX output the GPIO matrix routes onto the part's RX pin."""
        out_sel = (ctypes.c_uint32 * UART_OUT_SEL_COUNT).from_address(
            lib.qemu_picsimlab_get_internals(2))
        sig = int(out_sel[rx_gpio]) & 0x1FF
        for uart, s in UART_MATRIX_SIGNALS.items():
            if s == sig:
                return uart
        return None

    def _uart_framing(uart: int) -> dict:
        """The framing in UART `uart`'s CONF0 and baud registers (BQL held), as
        embedgym_parts/uart.py takes it. QEMU's re-entrancy guard reads 0 inside that
        UART's own MMIO handler, so callers there defer to a timer first."""
        value = _uart_register(uart, UART_CONF0)
        data_bits = 5 + ((value >> 2) & 3)
        stop = (value >> 4) & 3
        if data_bits < 7 or stop not in (1, 3):
            raise ValueError(f'UART{uart}: {data_bits} data bits with stop code {stop} is not modeled')
        parity = 'none' if not value & 2 else 'odd' if value & 1 else 'even'
        clkdiv_reg = _uart_register(uart, UART_CLKDIV)
        clk_conf = _uart_register(uart, UART_CLK_CONF)
        clkdiv = ((clkdiv_reg & 0xFFF) << 4) | ((clkdiv_reg >> 20) & 0xF)
        if clkdiv == 0:
            raise ValueError(f'UART{uart}: its CLKDIV of 0 is no baud rate')
        baud = (UART_SCLK_HZ[(clk_conf >> 20) & 3] << 4) / (clkdiv * (((clk_conf >> 12) & 0xFF) + 1))
        return {'baud': baud, 'data_bits': data_bits, 'parity': parity, 'stop_bits': 1 if stop == 1 else 2}

    def _uart_frame_ns(uart: int) -> int:
        """One frame of UART `uart` at the firmware's framing and baud rate (BQL held)."""
        framing = _uart_framing(uart)
        frame_bits = 1 + framing['data_bits'] + (framing['parity'] != 'none') + framing['stop_bits']
        return round(frame_bits * 1e9 / framing['baud'])

    # ── Host UART input (uart_send) ─────────────────────────────────────────
    # The host's bytes reach the RX FIFO one frame apart, the first one frame
    # after the send, as on a wire; QEMU loses a byte that finds the FIFO full.
    # A send queues behind the bytes still on the wire.
    class _HostUartWire:
        def __init__(self, uart: int) -> None:
            self.uart = uart
            self.queue: list = []  # (byte, frame_ns)
            self.due_ns = 0
            self.timer_cb = _TIMER_CB(self._on_arrival)
            self.timer_buf = _new_virtual_timer(self.timer_cb)

        def send(self, data: bytes) -> None:
            """Command-loop thread, BQL held."""
            frame_ns = _uart_frame_ns(self.uart)
            idle = not self.queue
            self.queue.extend((byte, frame_ns) for byte in data)
            if idle and self.queue:
                # Grading sends arrive while parked, and the clock read then
                # overshoots the park by ~1 ms.
                self.due_ns = _last_park_ns[0] if grading else int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL))
                self._arm()

        def _arm(self) -> None:
            self.due_ns += self.queue[0][1]
            _timer_mod(self.timer_buf, self.due_ns)

        def _on_arrival(self, _opaque) -> None:
            byte, _ = self.queue.pop(0)
            lib.qemu_picsimlab_uart_receive(self.uart, (ctypes.c_uint8 * 1)(byte), 1)
            if self.queue:
                self._arm()

    _host_uart_wires = {uart: _HostUartWire(uart) for uart in UART_BASES}

    if grading:
        _qmp_stop = lib.qmp_stop
        _qmp_stop.restype = None
        _qmp_stop.argtypes = [ctypes.c_void_p]
        _qmp_cont = lib.qmp_cont
        _qmp_cont.restype = None
        _qmp_cont.argtypes = [ctypes.c_void_p]
        _VM_STATE_CB = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_bool, ctypes.c_int)
        _add_vm_state_handler = lib.qemu_add_vm_change_state_handler
        _add_vm_state_handler.restype = ctypes.c_void_p
        _add_vm_state_handler.argtypes = [_VM_STATE_CB, ctypes.c_void_p]

        def _grading_now_ns() -> int:
            return int(_clock_get_ns(_QEMU_CLOCK_VIRTUAL))

        def _emit_periph_state() -> None:
            """Peripheral state (routing, pulls, LEDC duty) at the parked instant."""
            _refresh_signal_routing()
            _refresh_pin_pulls()
            try:
                for arr_ch in range(_ledc_sig_last - _ledc_sig_base + 1):
                    _emit_ledc_channel(arr_ch, parked=True)
            except Exception:
                pass

        def _emit_parked_state(t_ns: int) -> None:
            """Peripheral state at the parked instant, then run_stopped."""
            _last_park_ns[0] = t_ns
            _emit_periph_state()
            _emit({'type': 'run_stopped', 't_ns': t_ns})

        # A park is reported once the VM has stopped. Under icount the park
        # timer usually fires on the vCPU thread, where qmp_stop only requests
        # the stop for the main loop to complete; a run_to resuming the VM
        # before then would cancel the request and leave the vCPUs stopped.
        _park_report = [None]

        def _report_park() -> None:
            _emit_parked_state(_grading_now_ns())

        def _report_app_start() -> None:
            if _app_start_ns[0] is None:
                if _rebooted_before_app_start[0]:
                    message = 'the firmware rebooted before it started'
                else:
                    message = ('the firmware did not start within '
                               f'{_APP_START_TIMEOUT_NS / 1e9:g} s of power-on')
                _emit({'type': 'error', 'message': message, 'firmware_fault': True})
                return
            parked_ns = _grading_now_ns()
            _last_park_ns[0] = parked_ns
            _emit_periph_state()
            _emit({'type': 'app_started', 't_ns': _app_start_ns[0],
                   'parked_ns': parked_ns})

        @_TIMER_CB
        def _park_timer_cb(_opaque) -> None:
            # BQL held.
            if _app_start_pending[0]:
                # A run_to_app_start park: it reports app_started INSTEAD of
                # run_stopped, so a stale run_stopped can never race the
                # driver's next run_to.
                _app_start_pending[0] = False
                _park_report[0] = _report_app_start
            else:
                _park_report[0] = _report_park
            _qmp_stop(None)

        @_VM_STATE_CB
        def _on_vm_state(_opaque, running: bool, _state: int) -> None:
            # BQL held. Every vCPU has stopped, so all guest events <= the
            # park are already in the emit queue ahead of the report.
            report = _park_report[0]
            if running or report is None:
                return
            _park_report[0] = None
            report()

        _with_iothread_lock(lambda: _add_vm_state_handler(_on_vm_state, None))
        _park_timer_buf = _new_virtual_timer(_park_timer_cb)

        def _grading_run_to(target_ns: int) -> None:
            """Command-loop thread: resume until virtual target_ns, or report
            the current park immediately if the target is not in the future."""
            if _lock_iothread:
                _lock_iothread(b'esp32_worker.py:run_to', 0)
            try:
                if target_ns <= _grading_now_ns():
                    # Already at/past the target: re-report the park we are
                    # actually sitting on. Reading the clock here would report
                    # the post-stop overshoot as if it were the park time.
                    _emit_parked_state(max(_last_park_ns[0], target_ns))
                    return
                _timer_mod(_park_timer_buf, target_ns)
                _qmp_cont(None)
            finally:
                if _unlock_iothread:
                    _unlock_iothread()

        def _grading_run_to_app_start() -> None:
            """Command-loop thread: resume until the firmware's app-start
            marker leaves UART0, then park there. The armed deadline is only
            a virtual-time backstop — the marker filter re-arms the timer to
            fire immediately once it sees the marker."""
            if _app_start_ns[0] is not None or _app_start_pending[0]:
                _emit({'type': 'error',
                       'message': 'run_to_app_start already issued'})
                return
            if _lock_iothread:
                _lock_iothread(b'esp32_worker.py:run_to_app_start', 0)
            try:
                _app_start_pending[0] = True
                _timer_mod(_park_timer_buf,
                           _grading_now_ns() + _APP_START_TIMEOUT_NS)
                _qmp_cont(None)
            finally:
                if _unlock_iothread:
                    _unlock_iothread()

    # Pre-register initial sensors before letting QEMU execute firmware.
    for s in initial_sensors:
        gpio = int(s.get('pin', 0))
        sensor_type = s.get('sensor_type', '')
        with _sensors_lock:
            sensor_data: dict = {
                'type': sensor_type,
                **{k: v for k, v in s.items() if k not in ('sensor_type', 'pin')},
                'saw_low': False,
                'responding': False,
            }
            # Claim before the type dispatch, so a collision arms no timers and
            # writes no pins.
            _claim_sensor_gpios(gpio, sensor_data)
            # For I2C sensors, also create the slave state machine immediately
            # so _on_i2c_event can find it when the firmware's Wire.begin() runs.
            if sensor_type in _LOCAL_TYPES:
                sensor_data['local'] = _local_attach(
                    sensor_type, gpio, {k: v for k, v in s.items() if k not in ('sensor_type', 'pin')})
            elif sensor_type == 'bmp280':
                i2c_addr = int(s.get('addr', 0x76))
                slave = _BMP280Slave(i2c_addr)
                if 'temperature' in s: slave.update(float(s['temperature']), slave._press_hpa)
                if 'pressure'    in s: slave.update(slave._temp_c, float(s['pressure']))
                _i2c_slaves[i2c_addr] = slave
                sensor_data['i2c_addr'] = i2c_addr
                sensor_data['slave'] = slave
            elif sensor_type == 'ds3231':
                i2c_addr = int(s.get('addr', 0x68))
                slave = _DS3231Slave(_rtc_now_seconds)
                _i2c_slaves[i2c_addr] = slave
                sensor_data['i2c_addr'] = i2c_addr
                sensor_data['slave'] = slave
            elif sensor_type == 'epaper-ssd168x':
                # ePaper panel: backend decodes SPI traffic and emits
                # `epaper_update` events with the latched framebuffer.  The
                # `controller_family` payload field selects the decoder
                # ('ssd168x' or 'uc8159c') and ALSO determines the BUSY
                # polarity, because the two controller families use opposite
                # active levels in GxEPD2:
                #
                #   SSD168x family (1.54 / 2.13 / 2.9 / 4.2"):
                #     `_busy_level = HIGH` → BUSY=HIGH means "busy",
                #                            BUSY=LOW means "ready".
                #
                #   UltraChip family — UC8159c (5.65" ACeP) and UC8179/GD7965
                #   (7.5" 800x480): `_busy_level = LOW` → BUSY=LOW means "busy",
                #                            BUSY=HIGH means "ready".
                #
                # Pick the IDLE level per family and (a) seed the pin to IDLE
                # at registration so the firmware's first `_waitBusy()` —
                # which runs inside `_PowerOn()` / `_InitDisplay()` BEFORE any
                # frame is sent — sees "ready" and proceeds, and (b) use that
                # polarity when pulsing on frame flush below.
                comp_id = str(s.get('component_id', f'epaper-{gpio}'))
                width = int(s.get('width', 200))
                height = int(s.get('height', 200))
                refresh_ms = int(s.get('refresh_ms', 50))
                busy_pin = int(s.get('busy_pin', -1))
                # Read controller_family early; default to ssd168x for
                # back-compat with old frontends that didn't send it.
                ctl_family_early = str(s.get('controller_family', 'ssd168x'))
                # UltraChip controllers (uc8159c, uc8179) idle BUSY HIGH; the
                # SSD168x family idles BUSY LOW.
                busy_idle_level = 1 if ctl_family_early in ('uc8159c', 'uc8179') else 0
                busy_busy_level = 1 - busy_idle_level
                if busy_pin is not None and busy_pin >= 0:
                    try:
                        lib.qemu_picsimlab_set_pin(busy_pin + 1, busy_idle_level)
                    except Exception:
                        pass

                def _flush_factory(_comp_id=comp_id,
                                   _w=width, _h=height,
                                   _refresh=refresh_ms,
                                   _busy=busy_pin,
                                   _busy_busy=busy_busy_level,
                                   _busy_idle=busy_idle_level,
                                   _lib=lib):
                    """Build an on_flush callback bound to this slave's
                    component_id so the WS event can route to the right panel.
                    Pulses BUSY to its "busy" level for refresh_ms, then back
                    to "ready" — polarity per controller family (see above)."""
                    def _on_flush(frame):
                        try:
                            frame_b64 = base64.b64encode(frame.pixels).decode('ascii')
                        except Exception:
                            return
                        # NOTE: emit FLAT (fields at top level), like every other
                        # worker event. The backend's qemu_callback re-wraps the
                        # post-'type' payload under 'data' (simulation.py), so a
                        # nested 'data' here would double-wrap and the frontend's
                        # msg.data.component_id would be undefined (panel never
                        # renders). This was the long-standing "ESP32 ePaper is
                        # blank" bug.
                        _emit({
                            'type': 'epaper_update',
                            'component_id': _comp_id,
                            'width': _w,
                            'height': _h,
                            'frame_b64': frame_b64,
                            'refresh_ms': _refresh,
                        })
                        if _busy is not None and _busy >= 0:
                            try:
                                _lib.qemu_picsimlab_set_pin(_busy + 1, _busy_busy)

                                def _busy_idle_cb(_b=_busy, _lvl=_busy_idle):
                                    try:
                                        _lib.qemu_picsimlab_set_pin(_b + 1, _lvl)
                                    except Exception:
                                        pass

                                threading.Timer(_refresh / 1000.0, _busy_idle_cb).start()
                            except Exception:
                                pass
                    return _on_flush

                # Pick the decoder family from the payload. Defaults to
                # SSD168x for backward compatibility (initial frontends only
                # sent SSD168x); the UC8159c value is sent for ACeP panels.
                ctl_family = str(s.get('controller_family', 'ssd168x'))
                if ctl_family == 'uc8159c':
                    slave = _Uc8159cEpaperSlave(
                        component_id=comp_id, width=width, height=height,
                        on_flush=_flush_factory(),
                    )
                elif ctl_family == 'uc8179':
                    slave = _Uc8179EpaperSlave(
                        component_id=comp_id, width=width, height=height,
                        on_flush=_flush_factory(),
                    )
                else:
                    _is_bwr = 'bwr' in str(s.get('panel_kind', '')).lower()
                    slave = _Ssd168xEpaperSlave(
                        component_id=comp_id, width=width, height=height,
                        on_flush=_flush_factory(), is_bwr=_is_bwr,
                    )
                state = {
                    'slave': slave,
                    'dc_pin': int(s.get('dc_pin', -1)),
                    'cs_pin': int(s.get('cs_pin', -1)),
                    'rst_pin': int(s.get('rst_pin', -1)),
                    'busy_pin': busy_pin,
                    'cs_low': False,
                    'dc_high': False,
                    'refresh_ms': refresh_ms,
                    'controller_family': ctl_family,
                }
                _epaper_slaves[comp_id] = slave
                _epaper_state[comp_id] = state
                _sync_cs_events()
                sensor_data['epaper_component_id'] = comp_id
                _log(f"[epaper:{ctl_family}] registered '{comp_id}' "
                     f"({width}x{height}) "
                     f"DC={state['dc_pin']} CS={state['cs_pin']} "
                     f"RST={state['rst_pin']} BUSY={state['busy_pin']}")
            elif sensor_type in ('ssd1306', 'pcf8574'):
                default_addr = 0x3C if sensor_type == 'ssd1306' else 0x27
                i2c_addr = int(s.get('addr', default_addr))
                sink = _I2CWriteSink(i2c_addr, _emit)
                _i2c_slaves[i2c_addr] = sink
                sensor_data['i2c_addr'] = i2c_addr
                sensor_data['slave'] = sink
            elif sensor_type == 'custom-chip':
                # User-supplied chip compiled to WASM. The runtime loads the
                # binary in this same Python process so I2C callbacks fire
                # synchronously when QEMU calls _on_i2c_event — same fidelity
                # as the hardcoded slaves above.
                # See docs/wiki/custom-chips-esp32-backend-runtime.md
                try:
                    from app.services.wasm_chip_runtime import WasmChipRuntime
                    from app.services.wasm_chip_slave   import WasmChipI2CSlave
                except ImportError:
                    # Fallback: same pattern as esp32_i2c_slaves at the top of
                    # this file. The worker subprocess may run from a cwd that
                    # doesn't have `app.services` on sys.path.
                    import importlib.util, pathlib as _pl
                    _here = _pl.Path(__file__).parent
                    _spec_rt = importlib.util.spec_from_file_location(
                        'wasm_chip_runtime', _here / 'wasm_chip_runtime.py'
                    )
                    _mod_rt = importlib.util.module_from_spec(_spec_rt)
                    _spec_rt.loader.exec_module(_mod_rt)
                    WasmChipRuntime = _mod_rt.WasmChipRuntime
                    _spec_sl = importlib.util.spec_from_file_location(
                        'wasm_chip_slave', _here / 'wasm_chip_slave.py'
                    )
                    _mod_sl = importlib.util.module_from_spec(_spec_sl)
                    # The slave module imports from app.services.wasm_chip_runtime;
                    # patch sys.modules so that import resolves to our loaded module.
                    sys.modules['app.services.wasm_chip_runtime'] = _mod_rt
                    _spec_sl.loader.exec_module(_mod_sl)
                    WasmChipI2CSlave = _mod_sl.WasmChipI2CSlave
                wasm_b64 = s.get('wasm_b64', '')
                if not wasm_b64:
                    _log("[custom-chip] missing wasm_b64 in sensor payload")
                else:
                    try:
                        wasm_bytes = base64.b64decode(wasm_b64)
                        attrs      = s.get('attrs', {}) or {}
                        pin_map    = s.get('pin_map', {}) or {}

                        # ── Plumbing: hook the runtime to QEMU's live peripherals ──
                        # GPIO output: chip's vx_pin_write → qemu_picsimlab_set_pin
                        def _chip_pin_writer(gpio: int, value: int, _lib=lib):
                            _lib.qemu_picsimlab_set_pin(gpio + 1, value)

                        # GPIO input: chip reads current QEMU pin state.
                        def _chip_pin_reader(gpio: int, _store=_pin_state):
                            return int(_store.get(gpio, 0)) & 1

                        # UART RX: chip's vx_uart_write → inject bytes into firmware UART.
                        # Acquire the iothread lock ONLY if we don't already hold it
                        # (typical case: the chip's vx_uart_write is fired from inside
                        # _on_uart_tx, which is already in the QEMU thread holding the
                        # lock — re-acquiring there triggers an assertion).
                        def _chip_uart_writer(uart_id: int, data: bytes,
                                              _lib=lib,
                                              _lock=_lock_iothread,
                                              _unlock=_unlock_iothread,
                                              _is_locked=_iothread_locked):
                            buf = (ctypes.c_uint8 * len(data))(*data)
                            need_lock = bool(_lock) and (not _is_locked or not _is_locked())
                            if need_lock:
                                _lock(b'esp32_worker.py:custom-chip', 0)
                            try:
                                _lib.qemu_picsimlab_uart_receive(int(uart_id), buf, len(data))
                            finally:
                                if need_lock and _unlock:
                                    _unlock()

                        # Timer arm: just track this runtime so the scheduler thread
                        # picks up the new deadline on its next iteration.
                        def _chip_timer_scheduler(rt):
                            if rt not in _chip_timer_runtimes:
                                _chip_timer_runtimes.append(rt)

                        runtime = WasmChipRuntime(
                            wasm_bytes, attrs, _emit,
                            pin_map=pin_map,
                            pin_writer=_chip_pin_writer,
                            pin_reader=_chip_pin_reader,
                            uart_writer=_chip_uart_writer,
                            timer_scheduler=_chip_timer_scheduler,
                        )
                        runtime.run_chip_setup()

                        if runtime.i2c_address is not None:
                            slave = WasmChipI2CSlave(runtime.i2c_address, runtime)
                            _i2c_slaves[runtime.i2c_address] = slave
                            sensor_data['i2c_addr'] = runtime.i2c_address
                            sensor_data['slave']    = slave
                            _log(f"[custom-chip] I2C slave registered at 0x{runtime.i2c_address:02x}")
                        if runtime.uart_config is not None:
                            _chip_uart_runtimes.append(runtime)
                            _log("[custom-chip] UART chip registered on UART0")
                        if runtime.spi_config is not None:
                            _chip_spi_runtimes.append(runtime)
                            _sync_cs_events()
                            _log("[custom-chip] SPI chip registered")
                        if runtime.has_pin_watches():
                            _chip_pin_watch_runtimes.append(runtime)
                            _log(f"[custom-chip] pin watches registered: {list(runtime._pin_watches.keys())}")
                        if (runtime.i2c_address is None and runtime.uart_config is None
                                and runtime.spi_config is None):
                            _log("[custom-chip] WASM loaded but no I2C/UART/SPI peripherals declared "
                                 "— chip is GPIO-only")
                        sensor_data['runtime'] = runtime
                    except Exception as e:
                        _log(f"[custom-chip] failed to load: {e!r}")
            if 'i2c_addr' in sensor_data and sensor_type in I2C_SENSOR_TYPES:
                sensor_data['slave']._embedgym_i2c_pins = sensor_i2c_pins(sensor_data)
            if hasattr(sensor_data.get('slave'), 'power_on'):
                sensor_data['slave'].power_on()
            _sensors[gpio] = sensor_data
    _sensors_ready.set()
    _log(f'_i2c_slaves registered: {list(_i2c_slaves.keys())}')

    _emit({'type': 'system', 'event': 'booted'})
    # Now that the initial components are registered, tell QEMU whether to
    # forward SPI CS toggles (only ePaper/custom-chip need them).
    _sync_cs_events()
    _log(f'QEMU started: machine={machine} firmware={firmware_path}')
    _log(f'QEMU args: {[a.decode() for a in args_list]}')

    # ── 6.5 Custom-chip timer thread ──────────────────────────────────────────
    # Wakes on each chip's next_timer_deadline. Acquires the QEMU IO-thread lock
    # before firing callbacks because vx_pin_write inside a timer would touch
    # picsimlab_set_pin which requires the lock.
    def _chip_timer_thread() -> None:
        while not _stopped.is_set():
            # Find the soonest deadline across all chips with active timers.
            soonest_ns: int | None = None
            for rt in list(_chip_timer_runtimes):
                d = rt.next_timer_deadline()
                if d is not None and (soonest_ns is None or d < soonest_ns):
                    soonest_ns = d
            if soonest_ns is None:
                # No active timers — sleep a bit and re-check.
                _stopped.wait(0.050)
                continue
            now_ns = time.monotonic_ns() - _t0_ref[0]
            wait_ns = max(0, soonest_ns - now_ns)
            if wait_ns > 0:
                _stopped.wait(wait_ns / 1e9)
                if _stopped.is_set():
                    break
            # Fire under the IO-thread lock so any pin_write the timer triggers is safe.
            if _lock_iothread:
                _lock_iothread(b'esp32_worker.py:chip_timer', 0)
            try:
                for rt in list(_chip_timer_runtimes):
                    try:
                        rt.fire_due_timers()
                    except Exception as e:
                        _log(f'[custom-chip timer] error: {e!r}')
            finally:
                if _unlock_iothread:
                    _unlock_iothread()

    _t0_ref = [time.monotonic_ns()]   # used so the timer thread can compute "now"
    _timer_t = threading.Thread(target=_chip_timer_thread, daemon=True, name='chip-timer')
    _timer_t.start()

    # ── 7. LEDC polling thread (100 ms interval) ──────────────────────────────

    def _ledc_poll_thread() -> None:
        while not _stopped.wait(0.1):
            try:
                # Reconcile the GPIO Matrix mirror first; any routing
                # changes the callback missed are emitted as
                # `gpio_routing` events so frontend's SignalRouter is
                # in sync before duty updates land.
                _refresh_signal_routing()
                # Reconcile internal pull-up/down config (INPUT_PULLUP etc.)
                # so the frontend's netlist can add the matching resistor.
                _refresh_pin_pulls()
                for arr_ch in range(_ledc_sig_last - _ledc_sig_base + 1):
                    _emit_ledc_channel(arr_ch, parked=True)
            except Exception:
                pass

    # In grading mode the wall-clock poll would interleave nondeterministically
    # with guest events; the run_to park callback scans the same internals at
    # every park instead, which is the only moment the harness observes.
    if not grading:
        threading.Thread(target=_ledc_poll_thread, daemon=True, name='ledc-poll').start()

    # ── 8. Command loop (main thread reads original stdin pipe) ───────────────

    for raw_line in _commands:
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        try:
            cmd = json.loads(raw_line)
        except Exception:
            continue

        c = cmd.get('cmd', '')

        if c == 'run_to':
            if not _grading_run_to:
                _emit({'type': 'error',
                       'message': 'run_to requires grading mode'})
            else:
                _grading_run_to(int(cmd['t_ns']))

        elif c == 'run_to_app_start':
            if not _grading_run_to_app_start:
                _emit({'type': 'error',
                       'message': 'run_to_app_start requires grading mode'})
            else:
                _grading_run_to_app_start()

        elif c == 'sync':
            # Ordered-channel barrier: this loop executes commands strictly
            # in order, so by the time sync_done goes out every earlier
            # set_pin/set_adc/sensor_update/uart_send has completed its
            # ctypes call into QEMU.
            _emit({'type': 'sync_done', 'id': int(cmd.get('id', 0))})

        elif c == 'get_time':
            if not _grading_now_ns:
                _emit({'type': 'error',
                       'message': 'get_time requires grading mode'})
            else:
                _emit({'type': 'time', 't_ns': _grading_now_ns()})

        elif c == 'watch_pins':
            _with_iothread_lock(lambda: _gpio_reports.watch(cmd['pins']))

        elif c == 'set_pin':
            # Identity pinmap: slot = gpio_num + 1
            lib.qemu_picsimlab_set_pin(int(cmd['pin']) + 1, int(cmd['value']))

        elif c == 'set_adc':
            # The count is always on the 3.3 V (ESP 11 dB) scale; the S3's
            # QEMU SENS stub rescales it per channel from SENS_SAR_ATTEN1/2.
            raw_v = int(int(cmd['millivolts']) * 4095 / 3300)
            ch = int(cmd['channel'])
            clamped = max(0, min(4095, raw_v))
            lib.qemu_picsimlab_set_apin(ch, clamped)

        elif c == 'set_adc_raw':
            lib.qemu_picsimlab_set_apin(int(cmd['channel']),
                                        max(0, min(4095, int(cmd['raw']))))

        elif c == 'set_adc_waveform':
            # Push a periodic 12-bit waveform LUT to QEMU so the SAR ADC
            # peripheral can interpolate against its virtual clock on every
            # MMIO read. Matches the per-read fidelity of AVR/RP2040.
            #
            # libqemu-xtensa must export `qemu_picsimlab_set_apin_waveform`;
            # if not (older binary), silently downgrade to a single-sample
            # `set_apin` so circuits with waveforms still produce *something*.
            try:
                ch = int(cmd['channel'])
                b64 = cmd.get('samples_u12_b64', '') or ''
                period_ns = int(cmd.get('period_ns', 0))
                if b64 and period_ns > 0 and hasattr(lib, 'qemu_picsimlab_set_apin_waveform'):
                    raw = base64.b64decode(b64)
                    # Samples are little-endian uint16. Allocate a C buffer and
                    # hand QEMU a pointer; the waveform setter copies the data
                    # internally.
                    n = len(raw) // 2
                    if n > 0:
                        arr_type = ctypes.c_uint16 * n
                        arr = arr_type.from_buffer_copy(raw[:n * 2])
                        lib.qemu_picsimlab_set_apin_waveform(
                            ch,
                            arr,
                            ctypes.c_int(n),
                            ctypes.c_uint64(period_ns),
                        )
                else:
                    # Clear waveform: fall back to last-known DC value (no-op if
                    # the API isn't available — QEMU just keeps whatever was
                    # last written via `set_apin`).
                    if hasattr(lib, 'qemu_picsimlab_set_apin_waveform'):
                        lib.qemu_picsimlab_set_apin_waveform(
                            ch, None, ctypes.c_int(0), ctypes.c_uint64(0)
                        )
            except Exception as err:
                # Never let an ADC-waveform failure kill the worker — log to
                # stderr and keep the guest running with its last DC sample.
                print(f'[esp32_worker] set_adc_waveform failed: {err}',
                      file=sys.stderr, flush=True)

        elif c == 'uart_send':
            data = base64.b64decode(cmd['data'])
            uart = int(cmd.get('uart', 0))
            # Must hold the QEMU IO-thread lock: uart_receive injects a UART-RX
            # interrupt into the guest CPU and QEMU asserts the lock is held.
            if _lock_iothread:
                _lock_iothread(b'esp32_worker.py', 0)
            try:
                if 's3' in machine:
                    try:
                        _host_uart_wires[uart].send(data)
                    except ValueError as exc:
                        _emit({'type': 'error', 'message': f'uart_send uart={uart}: {exc}', 'rejected': True})
                else:
                    # Only the S3's UART clock is modeled, so these bytes land at once.
                    buf = (ctypes.c_uint8 * len(data))(*data)
                    lib.qemu_picsimlab_uart_receive(uart, buf, len(data))
            finally:
                if _unlock_iothread:
                    _unlock_iothread()

        elif c == 'set_i2c_response':
            _i2c_responses[int(cmd['addr'])] = int(cmd['response']) & 0xFF

        elif c == 'set_spi_response':
            _spi_response[0] = int(cmd['response']) & 0xFF

        elif c == 'sensor_attach':
            gpio = int(cmd['pin'])
            sensor_type = cmd.get('sensor_type', '')
            with _sensors_lock:
                sensor_data: dict = {
                    'type': sensor_type,
                    **{k: v for k, v in cmd.items()
                       if k not in ('cmd', 'pin', 'sensor_type')},
                    'saw_low': False,
                    'responding': False,
                }
                # A same-pin re-attach (the frontend re-sends on hot reload)
                # replaces the model, so its pins change hands too.
                replaced = _sensors.get(gpio)
                if replaced is not None:
                    _gpio_owners.release(replaced['owner'])
                _claim_sensor_gpios(gpio, sensor_data)
                if sensor_type in _LOCAL_TYPES:
                    pass  # attached below, with the BQL held
                elif sensor_type == 'bmp280':
                    i2c_addr = int(cmd.get('addr', 0x76))
                    slave = _BMP280Slave(i2c_addr)
                    _i2c_slaves[i2c_addr] = slave
                    sensor_data['i2c_addr'] = i2c_addr
                    sensor_data['slave'] = slave
                elif sensor_type == 'ds3231':
                    i2c_addr = int(cmd.get('addr', 0x68))
                    slave = _DS3231Slave(_rtc_now_seconds)
                    _i2c_slaves[i2c_addr] = slave
                    sensor_data['i2c_addr'] = i2c_addr
                    sensor_data['slave'] = slave
                elif sensor_type in ('ssd1306', 'pcf8574'):
                    default_addr = 0x3C if sensor_type == 'ssd1306' else 0x27
                    i2c_addr = int(cmd.get('addr', default_addr))
                    sink = _I2CWriteSink(i2c_addr, _emit)
                    _i2c_slaves[i2c_addr] = sink
                    sensor_data['i2c_addr'] = i2c_addr
                    sensor_data['slave'] = sink
                elif sensor_type == 'epaper-ssd168x':
                    # Runtime registration of an SSD168x ePaper panel. Mirrors
                    # the `_init_sensors` branch above. Component-id keyed so
                    # multiple panels on the same board route correctly.
                    comp_id = str(cmd.get('component_id', f'epaper-{gpio}'))
                    width = int(cmd.get('width', 200))
                    height = int(cmd.get('height', 200))
                    refresh_ms = int(cmd.get('refresh_ms', 50))
                    busy_pin = int(cmd.get('busy_pin', -1))

                    def _flush_factory_rt(_comp_id=comp_id,
                                          _w=width, _h=height,
                                          _refresh=refresh_ms,
                                          _busy=busy_pin,
                                          _lib=lib):
                        def _on_flush(frame):
                            try:
                                frame_b64 = base64.b64encode(frame.pixels).decode('ascii')
                            except Exception:
                                return
                            # Emit FLAT (see the _init_sensors path) — the backend
                            # re-wraps under 'data', so a nested 'data' here would
                            # double-wrap and the frontend would never render.
                            _emit({
                                'type': 'epaper_update',
                                'component_id': _comp_id,
                                'width': _w,
                                'height': _h,
                                'frame_b64': frame_b64,
                                'refresh_ms': _refresh,
                            })
                            if _busy is not None and _busy >= 0:
                                try:
                                    _lib.qemu_picsimlab_set_pin(_busy + 1, 1)

                                    def _busy_low(_b=_busy):
                                        try:
                                            _lib.qemu_picsimlab_set_pin(_b + 1, 0)
                                        except Exception:
                                            pass

                                    threading.Timer(_refresh / 1000.0, _busy_low).start()
                                except Exception:
                                    pass
                        return _on_flush

                    ctl_family = str(cmd.get('controller_family', 'ssd168x'))
                    if ctl_family == 'uc8159c':
                        slave = _Uc8159cEpaperSlave(
                            component_id=comp_id, width=width, height=height,
                            on_flush=_flush_factory_rt(),
                        )
                    elif ctl_family == 'uc8179':
                        slave = _Uc8179EpaperSlave(
                            component_id=comp_id, width=width, height=height,
                            on_flush=_flush_factory_rt(),
                        )
                    else:
                        _is_bwr = 'bwr' in str(cmd.get('panel_kind', '')).lower()
                        slave = _Ssd168xEpaperSlave(
                            component_id=comp_id, width=width, height=height,
                            on_flush=_flush_factory_rt(), is_bwr=_is_bwr,
                        )
                    state = {
                        'slave': slave,
                        'dc_pin': int(cmd.get('dc_pin', -1)),
                        'cs_pin': int(cmd.get('cs_pin', -1)),
                        'rst_pin': int(cmd.get('rst_pin', -1)),
                        'busy_pin': busy_pin,
                        'cs_low': False,
                        'dc_high': False,
                        'refresh_ms': refresh_ms,
                        'controller_family': ctl_family,
                    }
                    _epaper_slaves[comp_id] = slave
                    _epaper_state[comp_id] = state
                    _sync_cs_events()
                    sensor_data['epaper_component_id'] = comp_id
                if 'i2c_addr' in sensor_data and sensor_type in I2C_SENSOR_TYPES:
                    sensor_data['slave']._embedgym_i2c_pins = sensor_i2c_pins(sensor_data)
                _sensors[gpio] = sensor_data
            if hasattr(sensor_data.get('slave'), 'power_on'):
                _with_iothread_lock(sensor_data['slave'].power_on)
            if sensor_type in _LOCAL_TYPES:
                fields = {k: v for k, v in cmd.items() if k not in ('cmd', 'pin', 'sensor_type')}

                def _attach_local() -> None:
                    sensor_data['local'] = _local_attach(sensor_type, gpio, fields)
                _with_iothread_lock(_attach_local)
            _log(f'Sensor {sensor_type} attached on GPIO {gpio}')

        elif c == 'sensor_update':
            gpio = int(cmd['pin'])
            local = None
            with _sensors_lock:
                sensor = _sensors.get(gpio)
                if sensor:
                    for k, v in cmd.items():
                        if k not in ('cmd', 'pin'):
                            sensor[k] = v
                    stype = sensor.get('type')
                    slave = sensor.get('slave')
                    if 'local' in sensor:
                        local = sensor['local']
                    elif stype == 'bmp280' and slave is not None:
                        slave.update(
                            temperature_c =float(sensor.get('temperature', 25.0)),
                            pressure_hpa  =float(sensor.get('pressure', 1013.25)),
                        )
                    elif stype == 'ds3231' and slave is not None:
                        slave.temperatureC = float(sensor.get('temperature', 25.0))
                        if 'epoch' in cmd:
                            _rtc_set_epoch(slave, float(cmd['epoch']))
            # Outside _sensors_lock: the timer call takes the BQL, and the
            # QEMU thread takes _sensors_lock while holding the BQL.
            if local is not None:
                values = {k: v for k, v in cmd.items() if k not in ('cmd', 'pin')}

                def _update_local() -> None:
                    try:
                        local.update(values)
                    except ValueError as exc:
                        _log(f'{local.type}: {exc}')
                        _emit({'type': 'error', 'message': f'{local.type}: {exc}'})
                _with_iothread_lock(_update_local)

        elif c == 'sensor_detach':
            gpio = int(cmd['pin'])
            with _sensors_lock:
                sensor = _sensors.pop(gpio, None)
                if sensor:
                    _gpio_owners.release(sensor['owner'])
                if sensor and 'i2c_addr' in sensor:
                    _i2c_slaves.pop(sensor['i2c_addr'], None)
                if sensor and 'spi_cs' in sensor:
                    removed = _spi_slaves_by_cs.pop(sensor['spi_cs'], None)
                    if _spi_active_slave[0] is removed:
                        _spi_active_slave[0] = None
                    _sync_cs_events()
                if sensor and 'epaper_component_id' in sensor:
                    cid = sensor['epaper_component_id']
                    _epaper_slaves.pop(cid, None)
                    _epaper_state.pop(cid, None)
            if sensor and 'local' in sensor:
                _with_iothread_lock(sensor['local'].detach)
            _log(f'Sensor detached from GPIO {gpio}')

        # ── Cross-board I2C proxy slave ──────────────────────────────────
        # Installed by the frontend when an ESP32 board is wired across
        # the I2C bus to a peer board (Uno, Pico, …) that owns a virtual
        # device.  The frontend snapshots the device's register state and
        # pushes it here; we install a ProxySlave at the address so the
        # ESP32 firmware's Wire master reads succeed inside QEMU.
        elif c == 'proxy_i2c_register':
            i2c_addr = int(cmd.get('addr', 0)) & 0x7F
            try:
                regs = base64.b64decode(cmd.get('regs_b64', ''))
            except Exception as exc:
                _log(f'proxy_i2c_register: bad base64: {exc}')
                regs = b''
            # Pass _emit so writes from the ESP32 firmware get forwarded
            # back to the frontend as `proxy_i2c_complete` events.  The
            # frontend then replays the byte sequence on the actual
            # peer I2CDevice so its state (PCF8574 latch, SSD1306
            # GDDRAM, memory device registers …) stays in sync.
            _i2c_slaves[i2c_addr] = _ProxySlave(i2c_addr, regs, emit_fn=_emit)
            _log(f'proxy_i2c registered at 0x{i2c_addr:02x} ({len(regs)} bytes)')

        elif c == 'proxy_i2c_update':
            i2c_addr = int(cmd.get('addr', 0)) & 0x7F
            try:
                regs = base64.b64decode(cmd.get('regs_b64', ''))
            except Exception as exc:
                _log(f'proxy_i2c_update: bad base64: {exc}')
                regs = b''
            slave = _i2c_slaves.get(i2c_addr)
            if slave is not None and hasattr(slave, 'update_registers'):
                slave.update_registers(regs)
                _log(f'proxy_i2c updated at 0x{i2c_addr:02x} ({len(regs)} bytes)')

        elif c == 'proxy_i2c_unregister':
            i2c_addr = int(cmd.get('addr', 0)) & 0x7F
            popped = _i2c_slaves.pop(i2c_addr, None)
            if popped is not None:
                _log(f'proxy_i2c unregistered at 0x{i2c_addr:02x}')

        # ── ESP32-CAM frame injection ────────────────────────────────────
        # Pushes a JPEG (or other format) into the QEMU OV2640 device's
        # frame buffer via the velxio_push_camera_frame() symbol exported
        # by the rebuilt libqemu-xtensa. Feature-detected at runtime so
        # this branch is a no-op on a stock library.
        elif c == 'camera_attach':
            _log('camera_attach received (frame source ready)')

        elif c == 'camera_frame':
            try:
                payload = base64.b64decode(cmd.get('b64', ''))
            except Exception as exc:
                _log(f'camera_frame: bad base64: {exc}')
                payload = b''
            # Throttled trace — log every 30th frame so noisy streaming
            # leaves a footprint in the lib_manager log without spamming.
            _camera_frame_count[0] += 1
            n = _camera_frame_count[0]
            if n == 1 or n % 30 == 0:
                _log(f'camera_frame #{n} received ({len(payload)} bytes payload)')
            if payload:
                _push_camera_frame(payload)

        elif c == 'camera_detach':
            _push_camera_frame(b'')   # NULL/0 detaches in the C side

        elif c == 'stop':
            _stopped.set()
            # Request a clean shutdown via the QEMU main-loop thread.
            # qemu_system_shutdown_request() is safe to call from any thread:
            # it posts an event to the main loop which then tears down block
            # devices in the correct AIO context, avoiding the
            # "blk_exp_close_all_type: in_aio_context_home_thread" assertion
            # that fires when qemu_cleanup() is called directly from here.
            if _shutdown_request:
                try:
                    _shutdown_request(3)   # SHUTDOWN_CAUSE_HOST_SIGNAL = 3
                except Exception:
                    pass
            qemu_t.join(timeout=5.0)
            # Clean up temp firmware and eFuse files
            for path in (firmware_path, efuse_path):
                if path:
                    try:
                        os.unlink(path)
                    except OSError:
                        pass
            # Drain any queued events (crash/system notifications) before the
            # hard exit — the emit writer is a daemon thread and would lose
            # the tail otherwise. The sentinel ends its loop.
            try:
                _emit_q.put_nowait(None)
                for t in threading.enumerate():
                    if t.name == 'emit-writer':
                        t.join(timeout=2.0)
            except Exception:
                pass
            os._exit(0)


if __name__ == '__main__':
    main()
