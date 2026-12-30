#!/usr/bin/env python3
"""
nrf52_worker.py — Standalone Renode subprocess worker for the nRF52840-DK.

Runs as a child process of nrf52_manager and drives Renode in-process through
pyrenode3 (pythonnet). Grading (testbench) mode only: the guest advances only
on run_to, every guest event carries virtual time, and the time origin is the
CPU reset, so app start is t=0 and run_to_app_start answers immediately.

stdin  line 1 : JSON config
               {"firmware_b64": "<base64 ELF>", "machine": "nrf52840-dk",
                "grading": true,
                "watched_pins": [N, ...],   # GPIOs whose level changes go out (embedgym_parts/gpio_reports.py)
                "sensors": [{"sensor_type": "mpu6050", "pin": 304, "addr": 104}, ...],
                "ble": {"peer": "<path under $EMBEDGYM_ROOT>" | null}}   # "ble" optional
stdin  line 2+: JSON commands
               {"cmd": "set_pin",   "pin": N, "value": V}    # N = port*32 + pin
               {"cmd": "set_pin",   "pin": N, "value": V, "delay_ns": D}  # lands D virtual ns from now
               {"cmd": "uart_send", "uart": 0|1, "data": "<base64>"}   # paced at the UART's baud rate
               {"cmd": "sensor_attach", "sensor_type": S, "pin": N, "addr": A, ...}
               {"cmd": "sensor_attach", "sensor_type": "ltr390", "pin": N, "addr": 83,
                "int_pin": INT, "als": COUNTS, "uvs": COUNTS}   # int_pin only when INT is wired
               {"cmd": "sensor_attach", "sensor_type": "max32664", "pin": N, "addr": 85,
                "rst_pin": RST, "mfio_pin": MFIO, "heartRate": BPM, ...}   # the two pins only when both are wired
               {"cmd": "sensor_attach", "sensor_type": "membrane-keypad", "pin": R1,
                "r2_pin": R2, ..., "c4_pin": C4}   # GPIO numbers, absent = unwired
               {"cmd": "sensor_update", "pin": N, "<prop>": V, ...}
               {"cmd": "sensor_update", "pin": N, "keys": [[row, column], ...]}  # keypad
               {"cmd": "sensor_attach", "sensor_type": "hc-sr04", "pin": TRIG,
                "echo_pin": ECHO, "distance": CM}
               {"cmd": "sensor_attach", "sensor_type": "dht11", "pin": DATA,
                "temperature": C, "humidity": RH}
               {"cmd": "sensor_attach", "sensor_type": "ds18b20", "pin": DATA,
                "temperature": C}
               {"cmd": "sensor_attach", "sensor_type": "pa1616s", "pin": TX,
                "rx_pin": RX, "fix_pin": FIX, "pps_pin": PPS, "fix": BOOL, ...}
                # TX/RX are the GPIOs wired to the module's TX and RX; the three
                # optional pins only when wired
               {"cmd": "sensor_attach", "sensor_type": "bme280", "pin": CS, "transport": "spi"}
                # an SPI part: CS is the GPIO wired to its chip select
               {"cmd": "sensor_attach", "sensor_type": "hm10", "pin": 300, "tx_pin": TXD, "rx_pin": RXD,
                "rx_net": {"series", "high", "load"}, "pads": {PAD: {"gpio", "series", "high", "load"}},
                "identity": MAC, "retained": {...}, "partner": {...}, "pressed": []}
               {"cmd": "sensor_update", "pin": 300, "action": NAME, "partner": {...}, "data": [BYTES]}
               {"cmd": "sensor_detach", "pin": N}
               {"cmd": "set_adc",   "channel": AIN, "millivolts": MV}   # AIN 0..7, not a SAADC channel
               {"cmd": "run_to",    "t_ns": N}
               {"cmd": "run_to_app_start"}
               {"cmd": "sync",      "id": N}
               {"cmd": "get_time"}
               {"cmd": "peer_call",  "name": ACTION, "id": I}   # a BLE run with a peer
               {"cmd": "peer_state", "id": I}
               {"cmd": "watch_pins", "pins": [N, ...]}   # replaces the config's "watched_pins"
               {"cmd": "stop"}

A config with "ble" adds the phone (nrf52_ble.py): a second machine on one
BLE medium with the board, the machines run in serial, and Bumble is its host
on a virtual-time loop in lockstep with them. "peer" names a task's peer.py
(embedgym_ble/), which loads before booted. peer_call runs an action and peer_state
reads state() and the @check values, both while parked; what goes wrong on
the peer side fails the reply, never the worker.

The I2C and SPI parts are embedgym_parts/registry.py's, which wires each model; this
worker is its Host (LocalHost). An I2C model sits behind a Renode
Mocks.DummyI2CSlave on twi0 (Zephyr i2c0), addressed by the frontend at the
same virtual pin as on ESP32 (200 + 7-bit address). Its watched GPIOs refresh
on their edges and on every DIR / PIN_CNF write.

The membrane keypad is a passive switch matrix resolved here, not in the
frontend: a scan drives a line and reads the answer within microseconds, inside
one run_to. Its levels are recomputed on every key change, every DIR or PIN_CNF
write and every edge on one of its lines; nothing else moves them. A firmware
that polls the matrix without pause thus costs no Python per IN read.

The HC-SR04 is resolved here too: the firmware times an ECHO pulse that starts
0.6 ms after its own TRIG pulse, inside one run_to. The falling TRIG edge
schedules both ECHO edges on the machine's clock.

So is the DHT11: its 40-bit frame follows the host's start signal by 20 µs, on
the same line. The release of a start signal (an output edge, or a write that
turns the pin into an input or an open drain) schedules every edge of the reply
on the machine's clock.

And the DS18B20: a 1-Wire slave answers a read slot within microseconds of the
host's falling edge. The pull-down of a 0 bit lands in the edge hook itself;
its release and the presence pulse are scheduled on the machine's clock.

The line, GPIO and UART part models are shared with the ESP32 worker
(embedgym_parts/dht11.py, ds18b20.py, hc_sr04.py, membrane_keypad.py, pa1616s.py and
hm10.py through embedgym_parts/registry.py). This worker owns only the pins and the clock.

A UART part (pa1616s, hm10) is resolved here as well: its bursts run on the machine's
clock and a command is answered inside one run_to. The part reaches the UART
whose PSEL.RXD names the GPIO its TX is wired to, and hears the UART whose
PSEL.TXD names the GPIO its RX is wired to. Bytes toward the firmware arrive one
frame apart; a byte that finds no started receiver is lost. The hm10 reads the
firmware's baud rate, parity and stop bits from the UART at each frame; so does
the pa1616s at each byte.

An SPI part (bme280 with "transport": "spi") is resolved here too, full duplex byte
by byte. Renode binds no SPI controller to a pin, so every controller reaches
the same parts: a byte goes to the part whose CS GPIO the firmware drives LOW,
and a rising CS edge closes its frame. With no part selected MISO reads 0.

TWI0/SPI0/SPIM0, TWI1/SPI1/SPIM1 and SPI2/SPIM2 share a base address, and the
firmware's ENABLE write says which one is there. The repl holds one model per
address (twi0, twi1, spi2); the worker adds an EasyDMA SPIM to each and maps it
over the repl's model, for the CPU only, while ENABLE selects SPIM.
Configuration written while the address is disabled goes to the model ENABLE
selects next.

The SAADC is modeled here too (`Saadc`), registered over 0x40007000. The repl
has no SAADC; its SVD tag is consulted only inside ReportNonExistingRead/Write
(SystemBus.cs:2538-2543), after the peripheral lookup has missed, so the
registered model wins outright and there is nothing to shadow. It drives NVIC
line 7, which Zephyr's driver needs for every conversion. Levels are held per
AIN (set_adc's "channel"); an AIN without one reads its pin's digital level.
A conversion resolves CH[n].PSELP to one and scales
by CH[n].CONFIG's gain and reference and by RESOLUTION. It completes inside
the task write; only SAMPLERATE's timer mode paces conversions on the
machine's clock. A register outside the SAADC's map raises.

PWM0 is modeled here too (`Pwm`), registered over 0x4001C000 the same way,
on NVIC line 28. A channel reaches the frontend as a duty (`pwm_duty`), not as
edges: the pin would toggle at the PWM frequency and no part samples that
meaningfully. A SEQSTART reads the sequence buffer out of guest RAM, takes each
channel's compare against COUNTERTOP (bit 15 of a sequence word set = not
inverted) and reports the duty on the pin its PSEL.OUT names, with the
waveform's frequency (16 MHz / 2**PRESCALER / COUNTERTOP, halved in up-and-down
MODE; 0 for a constant level); STOP and a disable report 0. Zephyr writes the pin itself for a constant 0 % or 100 %,
stopping the peripheral, so those levels arrive as ordinary GPIO edges. A
playback resolves inside its SEQSTART; pwm1/pwm2/pwm3 are unmodeled.

stdout        : JSON event lines (one per line, flushed immediately)
               {"type": "system",      "event": "booted"}
               {"type": "system",      "event": "booted", "peer": {"actions": [...], "props": [...]}}  # a peer loaded
               {"type": "peer_result", "id": I, "ok": true}
               {"type": "peer_result", "id": I, "ok": false, "error": "..."}
               {"type": "peer_state",  "id": I, "state": {PROP: VALUE, ...}}
               {"type": "peer_state",  "id": I, "error": "..."}
               {"type": "gpio_change", "pin": N, "state": V, "t_ns": T}   # watched pins; no t_ns on a newly watched pin's level
               {"type": "gpio_dir",    "pin": N, "dir": V, "pull": P, "t_ns": T}  # 0=input 1=output; P 0=none 1=up 2=down
               {"type": "pwm_duty",    "pin": N, "duty": D, "frequency": HZ, "t_ns": T}  # D 0.0..1.0
               {"type": "uart_tx_t",   "uart": 0|1, "byte": V, "t_ns": T}
               {"type": "part_state",  "pin": N, "values": {...}, "t_ns": T}  # a worker model's element properties
               {"type": "run_stopped", "t_ns": T}
               {"type": "app_started", "t_ns": 0, "parked_ns": T}
               {"type": "sync_done",   "id": N}
               {"type": "time",        "t_ns": T}
               {"type": "error",       "message": "...", "rejected": true}  # rejected: a model refused what the firmware did; absent otherwise
               {"type": "error",       "message": "nrf: CPU abort [PC=0x...]: ...", "rejected": true}  # a CPU abort ends the worker; the phone's ("phone: ...") is not rejected

stderr        : debug logs and anything Renode prints (never protocol)

Environment: EMBEDGYM_RENODE_ROOT — Renode root (source checkout with
output/bin/Release, or a portable package); the platform repl and pyrenode3's
loader both resolve from it. DOTNET_ROOT — the .NET runtime pythonnet loads.
BLE runs: EMBEDGYM_BLE_CONTROLLER_ELF — the phone's hci_uart controller ELF;
EMBEDGYM_ROOT — the root "peer" resolves under (with a peer).
"""
import base64
import collections
import heapq
import itertools
import json
import os
import struct
import sys
import tempfile
import threading
import traceback

# The worker is launched by path, so its siblings are not on sys.path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from embedgym_parts.gpio_reports import GpioReports  # noqa: E402
from embedgym_parts.i2c.protocol import I2C_FINISH, I2C_READ, I2C_START_RECV, I2C_START_SEND, I2C_WRITE  # noqa: E402
from embedgym_parts.mcu_pins import McuPins  # noqa: E402
from embedgym_parts.pin_drive import pin_drive_emitter  # noqa: E402
from embedgym_parts.registry import TYPES as LOCAL_TYPES, Part  # noqa: E402
from nrf52_ble import PHONE_MACHINE, BleEnvironment  # noqa: E402
from nrf52_pwm import PwmOutputs, check_pwm_shorts, pwm_frequency_hz  # noqa: E402
from embedgym_ble.runtime import PeerError  # noqa: E402

MACHINE = 'nrf52840-dk'
PLATFORM_REPL = 'platforms/boards/nrf52840dk_nrf52840.repl'
QUANTUM_US = 10
# Renode charges every instruction 1/MIPS of virtual time. Zephyr's k_busy_wait
# on nRF52 is nrfx_coredep_delay_us: a SUBS/BHI loop costing 3 cycles per 2
# instructions at 64 MHz, i.e. 42.67 instructions per µs. The property is an
# integer, so 43 leaves the loop 0.8 % short.
CPU_MIPS = 43
PINS_PER_PORT = 32
PIN_COUNT = 48  # P0.00..P0.31, P1.00..P1.15; Renode still models 32 slots per port
# Every benchmark I2C overlay enables i2c0, and Renode binds the bus in the repl
# regardless of PSEL, so there is one bus to attach to.
I2C_BUS = 'twi0'
LINE_TIMING = {
    # The datasheet's 18 ms start signal, less the 0.8 % a k_busy_wait runs short.
    'dht11': {'start_min_ns': 17_800_000},
    # The datasheet's slave samples a write slot and holds a read-slot 0 anywhere in
    # 15-60 µs after the falling edge. A host here is only ever late (a GPIO call
    # costs 5-7 µs at CPU_MIPS, an interrupt ≈ 20 µs), so both sit at the late end.
    'ds18b20': {'write_sample_ns': 50_000, 'read0_hold_ns': 55_000},
}
UART_NAMES = ('uart0', 'uart1')
UART_FRAME_BITS = 10  # start, 8 data, stop
UART_PSEL_TXD_OFFSET = 0x50C
UART_PSEL_CTS_OFFSET = 0x510
UART_PSEL_RXD_OFFSET = 0x514
UART_PSEL_DISCONNECTED = 1 << 31
UART_BAUDRATE_OFFSET = 0x524
UART_BAUDRATE_UNIT = 16_000_000 / 2 ** 32  # baud per BAUDRATE count, UART and UARTE alike
UART_CONFIG_OFFSET = 0x56C  # PARITY bits 3:1 (0 excluded, 7 even), STOP bit 4
UART_PSEL_GPIO_MASK = 0x3F  # port*32 + pin
# (base address, NVIC line, the repl's model at the address)
SERIAL_SLOTS = ((0x40003000, 3, 'twi0'), (0x40004000, 4, 'twi1'), (0x40023000, 0x23, 'spi2'))
SERIAL_SLOT_SIZE = 0x1000
SERIAL_CONFIG_OFFSET = 0x200  # below it: tasks and events
SERIAL_ENABLE_OFFSET = 0x500
SERIAL_ENABLE_MASK = 0xF
SERIAL_ENABLE_DISABLED = 0
SERIAL_ENABLE_SPIM = 7
# SAADC register map (nRF52840 PS 6.22), modeled by Saadc over the SVD tag.
SAADC_BASE = 0x40007000
SAADC_SIZE = 0x1000
SAADC_IRQ = 7
SAADC_CHANNELS = 8
SAADC_CLOCK_HZ = 16_000_000
SAADC_VDD_MV = 3300
SAADC_AIN_GPIOS = (2, 3, 4, 5, 28, 29, 30, 31)  # AIN0..7 sit on these P0 pins
SAADC_TASKS_START, SAADC_TASKS_SAMPLE, SAADC_TASKS_STOP, SAADC_TASKS_CALIBRATEOFFSET = 0x000, 0x004, 0x008, 0x00C
SAADC_EVENTS_STARTED, SAADC_EVENTS_END, SAADC_EVENTS_DONE = 0x100, 0x104, 0x108
SAADC_EVENTS_RESULTDONE, SAADC_EVENTS_CALIBRATEDONE, SAADC_EVENTS_STOPPED = 0x10C, 0x110, 0x114
SAADC_EVENTS_CH_LIMITH, SAADC_EVENTS_CH_LIMITL, SAADC_EVENTS_CH_STRIDE = 0x118, 0x11C, 8
SAADC_INTEN, SAADC_INTENSET, SAADC_INTENCLR = 0x300, 0x304, 0x308
SAADC_STATUS = 0x400
SAADC_ENABLE = 0x500
SAADC_CH_PSELP, SAADC_CH_PSELN, SAADC_CH_CONFIG, SAADC_CH_LIMIT, SAADC_CH_STRIDE = 0x510, 0x514, 0x518, 0x51C, 16
SAADC_RESOLUTION, SAADC_OVERSAMPLE, SAADC_SAMPLERATE = 0x5F0, 0x5F4, 0x5F8
SAADC_RESULT_PTR, SAADC_RESULT_MAXCNT, SAADC_RESULT_AMOUNT = 0x62C, 0x630, 0x634
# nrfx's anomaly-212 workaround reads these and writes them back before every conversion.
SAADC_ANOMALY_212_OFFSETS = (0x640, 0x644, 0x648, 0xFFC)
# event offset → its INTEN bit
SAADC_EVENT_BITS = {
    SAADC_EVENTS_STARTED: 0, SAADC_EVENTS_END: 1, SAADC_EVENTS_DONE: 2,
    SAADC_EVENTS_RESULTDONE: 3, SAADC_EVENTS_CALIBRATEDONE: 4, SAADC_EVENTS_STOPPED: 5,
    **{SAADC_EVENTS_CH_LIMITH + n * SAADC_EVENTS_CH_STRIDE: 6 + 2 * n for n in range(SAADC_CHANNELS)},
    **{SAADC_EVENTS_CH_LIMITL + n * SAADC_EVENTS_CH_STRIDE: 7 + 2 * n for n in range(SAADC_CHANNELS)},
}
# plain storage → reset value
SAADC_STORAGE_RESET = {
    SAADC_RESOLUTION: 1, SAADC_OVERSAMPLE: 0, SAADC_SAMPLERATE: 0x7FF,
    SAADC_RESULT_PTR: 0, SAADC_RESULT_MAXCNT: 0,
    **{offset: 0 for offset in SAADC_ANOMALY_212_OFFSETS},
    **{SAADC_CH_PSELP + n * SAADC_CH_STRIDE: 0 for n in range(SAADC_CHANNELS)},
    **{SAADC_CH_PSELN + n * SAADC_CH_STRIDE: 0 for n in range(SAADC_CHANNELS)},
    **{SAADC_CH_CONFIG + n * SAADC_CH_STRIDE: 0x00020000 for n in range(SAADC_CHANNELS)},
    **{SAADC_CH_LIMIT + n * SAADC_CH_STRIDE: 0x7FFF8000 for n in range(SAADC_CHANNELS)},
}
SAADC_PSEL_NC, SAADC_PSEL_AIN0, SAADC_PSEL_AIN7, SAADC_PSEL_VDD, SAADC_PSEL_VDDHDIV5 = 0, 1, 8, 9, 13
SAADC_GAINS = ((1, 6), (1, 5), (1, 4), (1, 3), (1, 2), (1, 1), (2, 1), (4, 1))  # CONFIG.GAIN → (numerator, denominator)
SAADC_REF_MV = (600, 825)  # CONFIG.REFSEL → internal, VDD/4
SAADC_RESOLUTION_BITS = (8, 10, 12, 14)
SAADC_SAMPLERATE_CC_RANGE = (80, 2047)
# PWM register map (nRF52840 PS 6.17), modeled by Pwm over the SVD tag.
PWM_BASE = 0x4001C000
PWM_SIZE = 0x1000
PWM_IRQ = 28
PWM_CHANNELS = 4
PWM_TASKS_STOP, PWM_TASKS_SEQSTART, PWM_TASKS_SEQSTART_STRIDE, PWM_TASKS_NEXTSTEP = 0x004, 0x008, 4, 0x010
PWM_EVENTS_STOPPED = 0x104
PWM_EVENTS_SEQSTARTED, PWM_EVENTS_SEQEND, PWM_EVENTS_SEQ_STRIDE = 0x108, 0x110, 4
PWM_EVENTS_PWMPERIODEND, PWM_EVENTS_LOOPSDONE = 0x118, 0x11C
PWM_SHORTS = 0x200
PWM_INTEN, PWM_INTENSET, PWM_INTENCLR = 0x300, 0x304, 0x308
PWM_ENABLE, PWM_MODE, PWM_COUNTERTOP, PWM_PRESCALER, PWM_DECODER, PWM_LOOP = 0x500, 0x504, 0x508, 0x50C, 0x510, 0x514
PWM_SEQ_PTR, PWM_SEQ_CNT, PWM_SEQ_REFRESH, PWM_SEQ_ENDDELAY, PWM_SEQ_STRIDE = 0x520, 0x524, 0x528, 0x52C, 0x20
PWM_SEQUENCES = 2
PWM_PSEL_OUT, PWM_PSEL_STRIDE = 0x560, 4
PWM_PSEL_DISCONNECTED = 1 << 31
PWM_PSEL_GPIO_MASK = 0x3F
PWM_COMPARE_MASK = 0x7FFF  # SEQ value bits 14:0; bit 15 set = NOT inverted
PWM_PRESCALER_MASK = 0x7
PWM_MODE_UPDOWN_MASK = 0x1
PWM_LOOP_MASK = 0xFFFF
PWM_POLARITY_NORMAL = 1 << 15
PWM_DECODER_LOAD_INDIVIDUAL = 2
PWM_EVENT_BITS = {
    PWM_EVENTS_STOPPED: 1,
    PWM_EVENTS_SEQSTARTED: 2, PWM_EVENTS_SEQSTARTED + PWM_EVENTS_SEQ_STRIDE: 3,
    PWM_EVENTS_SEQEND: 4, PWM_EVENTS_SEQEND + PWM_EVENTS_SEQ_STRIDE: 5,
    PWM_EVENTS_PWMPERIODEND: 6, PWM_EVENTS_LOOPSDONE: 7,
}
PWM_STORAGE_RESET = {
    PWM_SHORTS: 0, PWM_MODE: 0, PWM_COUNTERTOP: 0x3FF, PWM_PRESCALER: 0,
    PWM_DECODER: 0, PWM_LOOP: 0,
    **{PWM_PSEL_OUT + n * PWM_PSEL_STRIDE: PWM_PSEL_DISCONNECTED for n in range(PWM_CHANNELS)},
    **{base + n * PWM_SEQ_STRIDE: 0
       for n in range(PWM_SEQUENCES)
       for base in (PWM_SEQ_PTR, PWM_SEQ_CNT, PWM_SEQ_REFRESH, PWM_SEQ_ENDDELAY)},
}
GPIO_IN_OFFSET = 0x10
GPIO_DIR_OFFSETS = (0x14, 0x18, 0x1C)  # DIR, DIRSET, DIRCLR
GPIO_PIN_CNF_OFFSET = 0x200
GPIOTE_CONFIG_OFFSET = 0x510
GPIOTE_CHANNELS = 8
GPIOTE_MODE_EVENT = 1
GPIOTE_OUTINIT = 1 << 20

# The protocol owns a private copy of the original stdout; fd 1 is pointed at
# stderr so nothing the .NET side writes to the console can land between events.
_proto = os.fdopen(os.dup(1), 'w', buffering=1)
os.dup2(2, 1)
_proto_lock = threading.Lock()


def _emit(obj: dict) -> None:
    with _proto_lock:
        _proto.write(json.dumps(obj) + '\n')
        _proto.flush()


def _log(msg: str) -> None:
    sys.stderr.write(f'[nrf52_worker] {msg}\n')
    sys.stderr.flush()


def _read_config() -> dict:
    cfg = json.loads(sys.stdin.readline())
    if cfg.get('grading') is not True:
        raise NotImplementedError('nrf52_worker implements grading mode only (config "grading": true)')
    if cfg.get('machine') != MACHINE:
        raise ValueError(f'unsupported machine {cfg.get("machine")!r}; only {MACHINE!r}')
    return cfg


def _renode_root() -> str:
    root = os.environ.get('EMBEDGYM_RENODE_ROOT')
    if not root:
        raise RuntimeError('EMBEDGYM_RENODE_ROOT is not set (path to the Renode root)')
    if not os.path.isfile(os.path.join(root, PLATFORM_REPL)):
        raise RuntimeError(f'{PLATFORM_REPL} not found under EMBEDGYM_RENODE_ROOT={root}')
    if not os.environ.get('DOTNET_ROOT'):
        raise RuntimeError('DOTNET_ROOT is not set (the .NET runtime directory pythonnet loads)')
    return root


def main() -> None:
    cfg = _read_config()
    root = _renode_root()
    os.environ['PYRENODE_PATH'] = root
    try:
        from pyrenode3 import interface_to_class
        from pyrenode3.wrappers import Emulation, Monitor
        from Antmicro.Renode import Emulator
        from Antmicro.Renode.Core import Emulation as CoreEmulation
        from Antmicro.Renode.Core import GPIO, MachineStateChangedEventArgs, Range
        from Antmicro.Renode.Core.Structure import NullRegistrationPoint
        from Antmicro.Renode.Core.Structure.Registers import IFlagRegisterField
        from Antmicro.Renode.Logging import Logger, LoggerBackend, LogLevel
        from Antmicro.Renode.Peripherals import IPeripheral
        from Antmicro.Renode.Peripherals.Bus import BusRangeRegistration, IDoubleWordPeripheral
        from Antmicro.Renode.Peripherals.GPIOPort import NRF52840_GPIO
        from Antmicro.Renode.Peripherals.SPI import ISPIPeripheral, NRF52840_SPI
        from Antmicro.Renode.PlatformDescription.UserInterface import PlatformDescriptionMachineExtensions
        from Antmicro.Renode.Time import TimeInterval
        from System import Action, AppDomain, Array, Boolean, Byte, Func, Int32, Int64, Object, UInt32, UInt64, UnhandledExceptionEventHandler
        from System.Reflection import BindingFlags
    except Exception as exc:
        raise RuntimeError(f'pyrenode3 failed to load Renode from {root} '
                           f'(DOTNET_ROOT={os.environ["DOTNET_ROOT"]}): {exc}') from exc

    def on_unhandled(_, args) -> None:
        """A raise inside a Renode callback (pin hook, I2C event, scheduled
        action) unwinds a .NET thread, not main(): the runtime aborts the
        process. This runs first and puts the cause on the protocol. Models
        raise ValueError for what the firmware did (an unsupported or invalid
        operation); any other exception is the simulator's own failure."""
        exc = args.ExceptionObject
        if exc.GetType().Name == 'PythonException' and issubclass(exc.Type, ValueError):
            _emit({'type': 'error', 'message': exc.Message, 'rejected': True})
        else:
            _emit({'type': 'error', 'message': f'{exc.GetType().Name}: {exc.Message}'})

    AppDomain.CurrentDomain.UnhandledException += UnhandledExceptionEventHandler(on_unhandled)

    Emulator.ShowAnalyzers = False
    e = Emulation()
    Monitor()
    emu = e.internal
    emu.Mode = CoreEmulation.EmulationMode.SynchronizedTimers
    emu.SetSeed(0)
    e.SetGlobalAdvanceImmediately(True)
    e.SetGlobalQuantum(TimeInterval.FromMicroseconds(QUANTUM_US))

    # A BLE run adds the phone's machine first, so that the board runs last in
    # every quantum and keeps the timing it has alone (nrf52_ble.py).
    ble = BleEnvironment(cfg['ble'], e, PLATFORM_REPL, CPU_MIPS) if 'ble' in cfg else None
    m = e.add_mach('nrf')
    m.load_repl(PLATFORM_REPL)
    # The repl has no DWT, so CYCCNT would read 0 and firmware timing pulses with
    # it would decode nothing. The core clock is 64 MHz.
    PlatformDescriptionMachineExtensions.LoadPlatformDescriptionFromString(
        m.internal, 'dwt: Miscellaneous.DWT @ sysbus 0xE0001000\n    frequency: 64000000')
    m.sysbus.cpu.internal.PerformanceInMips = UInt32(CPU_MIPS)
    with tempfile.NamedTemporaryFile(prefix='nrf52_', suffix='.elf', delete=False) as f:
        f.write(base64.b64decode(cfg['firmware_b64']))
        elf_path = f.name
    m.load_elf(elf_path)
    os.unlink(elf_path)
    mach = m.internal
    ports = [m.sysbus.gpio0.internal, m.sysbus.gpio1.internal]
    uarts = [getattr(m.sysbus, name).internal for name in UART_NAMES]

    class AbortLog(LoggerBackend):
        """Renode's log, which has no other backend here: each machine's CPU
        abort line, the only record of tlib's reason."""
        __namespace__ = 'Velxio'

        def __init__(self) -> None:
            super().__init__()
            self.lines: dict = {}  # machine name → "CPU abort [PC=0x…]: <reason>."

        def Log(self, entry, timestamp_type) -> None:
            if entry.Message.startswith('CPU abort ['):
                self.lines[entry.MachineName] = entry.Message

    abort_log = AbortLog()
    # Below the backend's Error level nothing is logged at all. Synchronous
    # logging stores the line on the CPU's thread before its machine aborts.
    abort_log.SetLogLevel(LogLevel.Error, -1)
    Logger.AddBackend(abort_log, 'velxio-abort')
    emu.CurrentLogger.SynchronousLogging = True

    def exit_on_abort(rejected: bool):
        """A machine's StateChanged hook. tlib aborts a CPU on what it cannot
        execute (an MRS of a system register it lacks, ...), Renode then aborts
        the CPU's machine, and the RunFor under way never returns. So the
        aborting CPU's thread reports the abort with Renode's line for it and
        ends the worker."""
        def hook(machine, args) -> None:
            if args.CurrentState != MachineStateChangedEventArgs.State.Aborted:
                return
            name = emu[machine]
            if name not in abort_log.lines:
                raise RuntimeError(f'machine {name} aborted with no CPU abort in Renode\'s log')
            error = {'type': 'error', 'message': f'{name}: {abort_log.lines[name]}'}
            if rejected:
                error['rejected'] = True
            _emit(error)
            os._exit(1)
        return hook

    mach.StateChanged += exit_on_abort(rejected=True)
    if ble is not None:
        # The phone is the simulator's own: its abort is no fault of the firmware.
        emu[PHONE_MACHINE].StateChanged += exit_on_abort(rejected=False)

    board_cpu = m.sysbus.cpu.internal
    time_source = mach.LocalTimeSource

    def now_ns() -> int:
        # On the CPU thread the clock only advances when a slice returns; sync it
        # to the current instruction, as Machine.ScheduleAction does, so hook
        # stamps and the delays computed from them share one base. Every pin
        # edge reads this clock, so it makes as few .NET calls as it can.
        if board_cpu.OnPossessedThread:
            board_cpu.SyncTime()
        return int(time_source.ElapsedVirtualTime.Ticks)  # 1 tick = 1 ns

    def private_field(peripheral, name: str):
        cls = peripheral.GetType()
        while cls is not None:
            field = cls.GetField(name, BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            if field is not None:
                return field
            cls = cls.BaseType
        raise RuntimeError(f'Renode {peripheral.GetType().Name} has no private field {name!r}; the worker reads it')

    cpu_cycle_residuum = private_field(board_cpu, 'executedResiduum')

    def edge_ns() -> int:
        # Renode's clock advances by whole µs of executed cycles and carries the
        # rest in a residuum, so now_ns() floors; a pulse-width check needs the
        # remainder. ScheduleAction counts from the floored clock, as now_ns() does.
        return now_ns() + int(cpu_cycle_residuum.GetValue(board_cpu)) * 1000 // CPU_MIPS

    if ble is not None:
        ble.attach(m, now_ns, QUANTUM_US * 1000, _log)

    pin_state = [False] * PIN_COUNT
    gpio_reports = GpioReports(_emit, cfg['watched_pins'], now_ns)
    edge_watchers: dict = {}   # gpio → on_edge(high, t_ns) of a embedgym_parts/registry.py part
    lines: dict = {}    # DATA gpio → SensorLine of a embedgym_parts/registry.py part
    pin_watchers: list = []  # PinWatch instances, refreshed from the pin and config-write hooks
    spi_parts: dict = {}   # CS gpio → SpiPart

    def pin_hook(gpio: int):
        def hook(state) -> None:
            value = bool(state)
            if pin_state[gpio] == value:
                return
            pin_state[gpio] = value
            gpio_reports.changed(gpio, int(value))
            if gpio in edge_watchers:
                edge_watchers[gpio](value, edge_ns())
            if gpio in lines:
                lines[gpio].on_host_change()
            for watcher in pin_watchers:
                if gpio in watcher.gpios:
                    watcher.refresh()
            if gpio in spi_parts and value:
                spi_parts[gpio].model.spi_deselect()
        return hook

    for gpio in range(PIN_COUNT):
        port, n = divmod(gpio, PINS_PER_PORT)
        interface_to_class(ports[port].Connections[n]).AddStateChangedHook(Action[Boolean](pin_hook(gpio)))

    def seed_gpiote_level(value, offset):
        """Renode's GPIOTE keeps a channel's last-seen level in OUTINIT and never
        samples the pin, so an event channel set up on a pin already idling HIGH
        would miss its first falling edge. Every CONFIG write in event mode gets
        the selected pin's present level written into that bit."""
        value = int(value)
        if (value & 0x3) != GPIOTE_MODE_EVENT:
            return UInt32(value)
        port, n = (value >> 13) & 0x1, (value >> 8) & 0x1F
        if ports[port].Pins[n].InputValue:
            return UInt32(value | GPIOTE_OUTINIT)
        return UInt32(value & ~GPIOTE_OUTINIT)

    mach.SystemBus.SetHookBeforePeripheralWrite[UInt32](
        m.sysbus.gpiote.internal, Func[UInt32, Int64, UInt32](seed_gpiote_level),
        Range(GPIOTE_CONFIG_OFFSET, 4 * GPIOTE_CHANNELS))

    uart_parts: list = []  # PartUart instances
    # Renode binds no UART to a pin; the firmware's PSEL writes say where each one sits.
    uart_pins = [{'txd': None, 'rxd': None} for _ in uarts]
    rx_started_field = private_field(uarts[0], 'rxStarted')

    def psel_hook(index: int):
        def hook(value, offset):
            psel = int(value)
            offset = int(offset)
            gpio = None if psel & UART_PSEL_DISCONNECTED else psel & UART_PSEL_GPIO_MASK
            if offset == UART_PSEL_TXD_OFFSET:
                uart_pins[index]['txd'] = gpio
            elif offset == UART_PSEL_RXD_OFFSET:
                uart_pins[index]['rxd'] = gpio
            elif offset == UART_PSEL_CTS_OFFSET:
                pass  # no part takes flow control
            else:
                raise ValueError(f'uart{index}: PSEL hook fired at offset {offset:#x}')
            return value
        return hook

    def char_hook(index: int):
        def hook(b) -> None:
            _emit({'type': 'uart_tx_t', 'uart': index, 'byte': int(b), 't_ns': now_ns()})
            for part in uart_parts:
                if part.rx_gpio is not None and part.rx_gpio == uart_pins[index]['txd']:
                    part.on_byte(int(b))
        return hook

    for index, uart in enumerate(uarts):
        uart.CharReceived += char_hook(index)
        mach.SystemBus.SetHookBeforePeripheralWrite[UInt32](
            uart, Func[UInt32, Int64, UInt32](psel_hook(index)),
            Range(UART_PSEL_TXD_OFFSET, UART_PSEL_RXD_OFFSET + 4 - UART_PSEL_TXD_OFFSET))

    def uart_baud(uart) -> int:
        # Renode's BaudRate knows the legacy UART's table only: 0 for UARTE's 115200.
        return round(int(uart.ReadDoubleWord(UART_BAUDRATE_OFFSET)) * UART_BAUDRATE_UNIT)

    def uart_receiving_on(gpio: int):
        """The UART whose RXD sits on the pin, while its receiver is started."""
        for index, uart in enumerate(uarts):
            if uart_pins[index]['rxd'] == gpio and rx_started_field.GetValue(uart):
                return uart
        return None

    pin_dir = [(0, 0)] * PIN_COUNT  # (direction, pull) last emitted
    output_dir = NRF52840_GPIO.PinDirection.Output

    def emit_dir_changes() -> None:
        for gpio in range(PIN_COUNT):
            port, n = divmod(gpio, PINS_PER_PORT)
            pin = ports[port].Pins[n]
            direction = 1 if pin.Direction == output_dir else 0
            pull = 1 if pin.PullMode == pull_up else 2 if pin.PullMode == pull_down else 0
            if pin_dir[gpio] != (direction, pull):
                pin_dir[gpio] = (direction, pull)
                _emit({'type': 'gpio_dir', 'pin': gpio, 'dir': direction, 'pull': pull, 't_ns': now_ns()})

    timed_drives: list = []  # heap of (due_ns, seq, gpio, value)
    timed_seq = itertools.count()

    def advance_to(target_ns: int) -> None:
        elapsed = now_ns()
        if target_ns > elapsed:
            emu.RunFor(TimeInterval.FromTicks(target_ns - elapsed))

    def run_to(target_ns: int) -> None:
        elapsed = now_ns()
        if target_ns < elapsed:
            raise ValueError(f'run_to {target_ns} ns is in the past (elapsed {elapsed} ns)')
        while timed_drives and timed_drives[0][0] <= target_ns:
            due_ns, _, gpio, value = heapq.heappop(timed_drives)
            advance_to(due_ns)
            set_pin(gpio, value)
        advance_to(target_ns)
        if ble is not None:
            ble.check_parked(now_ns())
        emit_dir_changes()
        _emit({'type': 'run_stopped', 't_ns': now_ns()})

    app_started = False

    def run_to_app_start() -> None:
        nonlocal app_started
        if app_started:
            raise RuntimeError('run_to_app_start already issued')
        app_started = True
        emit_dir_changes()
        _emit({'type': 'app_started', 't_ns': 0, 'parked_ns': now_ns()})

    def set_pin(gpio: int, value: bool) -> None:
        if not 0 <= gpio < PIN_COUNT:
            raise ValueError(f'set_pin {gpio}: pin must be 0..{PIN_COUNT - 1} (port*32 + pin)')
        port, n = divmod(gpio, PINS_PER_PORT)
        ports[port].OnGPIO(n, value)

    def set_pin_after(gpio: int, value: bool, delay_ns: int) -> None:
        if delay_ns <= 0:
            raise ValueError(f'set_pin {gpio}: delay_ns must be positive, got {delay_ns}')
        heapq.heappush(timed_drives, (now_ns() + delay_ns, next(timed_seq), gpio, value))

    class UartWire:
        """Bytes toward a UART's RXD, one frame apart on the machine's clock.
        `receiver` names the UART listening when a byte arrives; with none the
        byte is lost, as on the wire."""

        def __init__(self, receiver) -> None:
            self.receiver = receiver
            self.queue: collections.deque = collections.deque()  # (byte, frame_ns)
            self.due_ns = 0
            self.epoch = 0
            self.armed = None  # delegate of the scheduled arrival, kept alive until it runs

        def send(self, data: bytes, baud: int) -> None:
            frame_ns = round(UART_FRAME_BITS * 1e9 / baud)
            idle = not self.queue
            self.queue.extend((b, frame_ns) for b in data)
            if idle and self.queue:
                self.due_ns = now_ns()
                self._arm()

        def clear(self) -> None:
            self.queue.clear()
            self.epoch += 1

        def _arm(self) -> None:
            self.due_ns += self.queue[0][1]
            epoch = self.epoch
            self.armed = Action[TimeInterval](lambda _: self._on_arrival(epoch))
            delay_ns = self.due_ns - now_ns()
            # A scheduled action fires at its virtual time, not at the quantum's
            # end: an arrival a whole frame late is a worker bug at any baud rate.
            if delay_ns <= 0:
                raise RuntimeError(f'UartWire: arrival due {-delay_ns} ns ago')
            mach.ScheduleAction(TimeInterval.FromTicks(delay_ns), self.armed, None)

        def _on_arrival(self, epoch: int) -> None:
            if epoch != self.epoch:
                return
            byte, _ = self.queue.popleft()
            uart = self.receiver()
            if uart is not None:
                uart.WriteChar(byte)
            if self.queue:
                self._arm()

    def started_receiver(uart):
        return lambda: uart if rx_started_field.GetValue(uart) else None

    command_wires = [UartWire(started_receiver(uart)) for uart in uarts]

    def uart_send(uart: int, data_b64: str) -> None:
        if not 0 <= uart < len(uarts):
            raise ValueError(f'uart_send uart={uart}: the UARTs are 0..{len(uarts) - 1}')
        baud = uart_baud(uarts[uart])
        if baud == 0:
            _emit({'type': 'error', 'message': f'uart_send uart={uart}: the firmware\'s BAUDRATE value is no baud rate, the bytes are dropped', 'rejected': True})
            return
        command_wires[uart].send(base64.b64decode(data_b64), baud)

    bus = getattr(m.sysbus, I2C_BUS)
    # Bytes the controller holds back until the next start or stop.
    unsent_writes = private_field(bus.internal, 'masterToSlaveBuffer').GetValue(bus.internal)
    twi_error_event = IFlagRegisterField(private_field(bus.internal, 'errorInterruptPending').GetValue(bus.internal))
    twi_address_nack = IFlagRegisterField(private_field(bus.internal, 'addressNackError').GetValue(bus.internal))
    twi_data_nack = IFlagRegisterField(private_field(bus.internal, 'dataNackError').GetValue(bus.internal))
    twi_update_interrupts = bus.internal.GetType().GetMethod('UpdateInterrupts', BindingFlags.NonPublic | BindingFlags.Instance)

    def twi_nack(source) -> None:
        """What the TWI does when a byte goes unanswered: the ERRORSRC bit
        (ANACK for the address, DNACK for data) and EVENTS_ERROR, then the
        interrupt. Renode has no slave-side NACK."""
        source.Value = True
        twi_error_event.Value = True
        twi_update_interrupts.Invoke(bus.internal, None)

    class I2CSlaveBinding:
        """Feeds a DummyI2CSlave's callbacks to a embedgym_parts/i2c model as the
        QEMU-style event stream it consumes: Write(bytes) is a write START plus
        the bytes (none for an address-only write), the first Read(n) of a read
        phase is a read START then n reads, FinishTransmission is the STOP.
        The TWI flushes a write at the STOP or the next start, so a NACK the
        model gives its START or a byte is reported then, and the model gets
        nothing more until the STOP. Either way Zephyr's transfer fails with
        -EIO. Renode's STARTRX still raises RXDREADY with the byte enqueued
        here, 0xFF as a released bus reads; nrfx handles ERROR first and never
        reads it. The TWI controller also prefetches a byte on the RESUME of a
        write phase, before it flushes the write, and drops it at the next
        start: that Read never reaches the model, whose read-to-clear
        registers it would clear."""

        def __init__(self, addr: int, model) -> None:
            self.model = model
            self.reading = False
            self.refused = False
            name = f'i2c_{addr:02x}'
            PlatformDescriptionMachineExtensions.LoadPlatformDescriptionFromString(
                mach, f'{name}: Mocks.DummyI2CSlave @ {I2C_BUS} {addr:#x}')
            self.dummy = getattr(bus, name).internal
            self.dummy.DataReceived += Action[Array[Byte]](self._on_write)
            self.dummy.ReadRequested += Action[Int32](self._on_read)
            self.dummy.TransmissionFinished += Action(self._on_finish)

        def _on_write(self, data) -> None:
            self.reading = False
            if self.model is None or self.model.handle_event(I2C_START_SEND) != 0:
                self._refuse(twi_address_nack)
                return
            for b in bytes(data):
                if self.model.handle_event((b << 8) | I2C_WRITE) != 0:
                    self._refuse(twi_data_nack)
                    return

        def _on_read(self, count) -> None:
            if unsent_writes.Count:
                return
            if not self.reading and not self.refused:
                self.reading = True
                if self.model is None or self.model.handle_event(I2C_START_RECV) != 0:
                    self._refuse(twi_address_nack)
            if self.refused:
                self.dummy.EnqueueResponseBytes(Array[Byte]([0xFF] * int(count)))
                return
            self.dummy.EnqueueResponseBytes(
                Array[Byte]([self.model.handle_event(I2C_READ) for _ in range(int(count))]))

        def _refuse(self, source) -> None:
            self.refused = True
            twi_nack(source)

        def _on_finish(self) -> None:
            self.reading = False
            self.refused = False
            if self.model is not None:
                self.model.handle_event(I2C_FINISH)

    class ModelTimer:
        """A model's virtual-clock deadline, re-armed like QEMU's timer_mod:
        arming replaces the pending deadline. A fired deadline calls `tick` at
        the deadline itself — now_ns() may trail it by up to a quantum — and the
        next delay counts from it, so conversions keep their exact cadence."""

        def __init__(self, tick) -> None:
            self.tick = tick
            self.generation = 0
            self.firing_at = None
            self.pending = None  # the armed Action, held so .NET does not collect it

        def arm(self, due_ns: int) -> None:
            delay_ns = due_ns - (now_ns() if self.firing_at is None else self.firing_at)
            if delay_ns < 0:
                raise RuntimeError(f'{self.tick.__qualname__}: deadline {due_ns} ns is {-delay_ns} ns in the past')
            self.generation += 1
            generation = self.generation
            self.pending = Action[TimeInterval](lambda _: self._fire(generation, due_ns))
            mach.ScheduleAction(TimeInterval.FromTicks(delay_ns), self.pending, None)

        def _fire(self, generation: int, due_ns: int) -> None:
            if generation != self.generation:
                return
            self.firing_at = due_ns
            try:
                self.tick(due_ns)
            finally:
                self.firing_at = None

        def stop(self) -> None:
            self.generation += 1

    pull_up = NRF52840_GPIO.PullMode.PullUp
    pull_down = NRF52840_GPIO.PullMode.PullDown
    drive = NRF52840_GPIO.DriveMode
    open_when_low = (drive.OpenZeroStandardOne, drive.OpenZeroHighDriveOne)
    open_when_high = (drive.StandardZeroOpenOne, drive.HighDriveZeroOpenOne)

    class SpiPart:
        """An SPI register model behind its CS GPIO, selected while the firmware
        drives the pin LOW."""

        def __init__(self, model, cs: int) -> None:
            if not 0 <= cs < PIN_COUNT:
                raise ValueError(f'{type(model).__name__}: CS pin {cs} must be 0..{PIN_COUNT - 1} (port*32 + pin)')
            self.model = model
            self.port, self.n = divmod(cs, PINS_PER_PORT)

        def selected(self) -> bool:
            pin = ports[self.port].Pins[self.n]
            return pin.Direction == output_dir and not pin.OutputValue

    class SpiWires(Object, ISPIPeripheral, IPeripheral):
        """SCK, MOSI and MISO as the one peripheral a Renode SPI controller
        holds. The controllers never call FinishTransmission: a frame ends on
        the CS edge, in pin_hook."""
        __namespace__ = 'Velxio'

        def Transmit(self, mosi):
            selected = [part for part in spi_parts.values() if part.selected()]
            if len(selected) > 1:
                raise ValueError(f'spi: the firmware selects {len(selected)} parts at once')
            if not selected:
                return 0
            return selected[0].model.spi_transfer(int(mosi))

        def FinishTransmission(self) -> None:
            raise NotImplementedError('spi: FinishTransmission from a controller; frames end on the CS edge')

        def Reset(self) -> None:
            """The wires hold no state."""

    cpu = m.sysbus.cpu.internal
    nvic = m.sysbus.nvic.internal

    class SerialSlot:
        """One base address the repl gives to a TWI or a legacy SPI (the
        resident), which the SoC shares with an EasyDMA SPIM. The worker maps a
        SPIM over the resident, for the CPU only, while ENABLE selects it.
        Configuration written while the address is disabled is kept and handed
        to the model that ENABLE selects next, as the SoC's shared registers
        would hold it."""

        def __init__(self, base: int, irq: int, resident: str) -> None:
            self.range = Range(base, SERIAL_SLOT_SIZE)
            self.irq = irq
            self.resident = getattr(m.sysbus, resident).internal
            self.spim = None
            self.enable = SERIAL_ENABLE_DISABLED
            self.config: dict = {}  # offset → value, in write order
            self.hook = Func[UInt32, Int64, UInt32](self._on_write)
            self._hook(self.resident)

        def _hook(self, peripheral) -> None:
            mach.SystemBus.SetHookBeforePeripheralWrite[UInt32](peripheral, self.hook, Range(0, SERIAL_SLOT_SIZE))

        def _on_write(self, value, offset):
            offset = int(offset)
            if offset != SERIAL_ENABLE_OFFSET:
                if self.enable == SERIAL_ENABLE_DISABLED and offset >= SERIAL_CONFIG_OFFSET:
                    self.config.pop(offset, None)
                    self.config[offset] = value
                return value
            self.enable = int(value) & SERIAL_ENABLE_MASK
            wants_spim = self.enable == SERIAL_ENABLE_SPIM
            if self.enable == SERIAL_ENABLE_DISABLED or wants_spim == (self.spim is not None):
                return value
            # The bus still hands `value` to the model it found before this hook,
            # which by then is disabled and ignores an ENABLE value not its own.
            if wants_spim:
                self.resident.WriteDoubleWord(SERIAL_ENABLE_OFFSET, UInt32(SERIAL_ENABLE_DISABLED))
                self.spim = NRF52840_SPI(mach, True)
                mach.SystemBus.Register(self.spim, BusRangeRegistration(self.range, 0, cpu))
                self.spim.IRQ.Connect(nvic, self.irq)
                self.spim.Register(SpiWires(), NullRegistrationPoint.Instance)
                self._hook(self.spim)
                selected = self.spim
            else:
                mach.SystemBus.Unregister(self.spim)
                self.spim = None
                selected = self.resident
            _log(f'{int(self.range.StartAddress):#x} is now {"the SPIM" if wants_spim else "the repl model"} (ENABLE {self.enable})')
            for config_offset, config_value in self.config.items():
                selected.WriteDoubleWord(config_offset, config_value)
            selected.WriteDoubleWord(SERIAL_ENABLE_OFFSET, value)
            return value

    serial_slots = [SerialSlot(*slot) for slot in SERIAL_SLOTS]
    m.sysbus.spi2.internal.Register(SpiWires(), NullRegistrationPoint.Instance)

    class Saadc(Object, IDoubleWordPeripheral, IPeripheral):
        """The SoC's SAADC, absent from the repl. A conversion completes inside
        the task write that asks for it; only SAMPLERATE's timer mode paces
        conversions on the machine's clock, started by the firmware's SAMPLE
        task and ended by STOP. A result is derived from the channel's CONFIG
        and RESOLUTION; a burst is one conversion, the levels being static.
        Levels are held per AIN; a conversion resolves the channel's PSEL to
        one. The line to the NVIC is high while an enabled event is latched."""
        __namespace__ = 'Velxio'

        def __init__(self) -> None:
            super().__init__()
            self.IRQ = GPIO()
            self.levels: dict = {}  # AIN → mV
            self.timer_gen = 0
            self.tick_actions: dict = {}  # timer generation → its delegate, kept alive until it runs
            self.Reset()

        def Reset(self) -> None:
            self.regs = dict(SAADC_STORAGE_RESET)
            self.events = {offset: 0 for offset in SAADC_EVENT_BITS}
            self.inten = 0
            self.enabled = False
            self.buffer = None  # (ptr, maxcnt) latched by START, until END or STOP
            self.next_buffer = None  # a START issued while a buffer is active takes over at its END
            self.amount = 0
            self.samples_left = 1  # SAMPLE tasks until the next result, oversampling without burst
            self.timer_gen += 1
            self._update_irq()

        def set_level(self, ain: int, mv: int) -> None:
            if not 0 <= ain < SAADC_CHANNELS:
                raise ValueError(f'set_adc: channel {ain} must be an AIN 0..{SAADC_CHANNELS - 1}')
            if mv < 0:
                raise ValueError(f'set_adc: AIN{ain} {mv} mV is below GND')
            self.levels[ain] = mv

        def ReadDoubleWord(self, offset):
            offset = int(offset)
            if offset in self.regs:
                value = self.regs[offset]
            elif offset in self.events:
                value = self.events[offset]
            elif offset in (SAADC_INTEN, SAADC_INTENSET, SAADC_INTENCLR):
                value = self.inten
            elif offset == SAADC_STATUS:
                value = 0
            elif offset == SAADC_ENABLE:
                value = int(self.enabled)
            elif offset == SAADC_RESULT_AMOUNT:
                value = self.amount
            elif offset in (SAADC_TASKS_START, SAADC_TASKS_SAMPLE, SAADC_TASKS_STOP, SAADC_TASKS_CALIBRATEOFFSET):
                value = 0
            else:
                raise ValueError(f'saadc: read of unmodeled register {offset:#05x}')
            return UInt32(value)

        def WriteDoubleWord(self, offset, value):
            offset, value = int(offset), int(value)
            if offset in self.regs:
                self.regs[offset] = value
            elif offset in self.events:
                if value == 0:
                    self.events[offset] = 0
            elif offset == SAADC_INTEN:
                self.inten = value
            elif offset == SAADC_INTENSET:
                self.inten |= value
            elif offset == SAADC_INTENCLR:
                self.inten &= ~value
            elif offset == SAADC_ENABLE:
                self.enabled = bool(value & 1)
                if not self.enabled:
                    self.buffer = self.next_buffer = None
                    self.timer_gen += 1
            elif offset == SAADC_TASKS_START:
                if value & 1:
                    self._start()
            elif offset == SAADC_TASKS_SAMPLE:
                if value & 1:
                    self._sample_task()
            elif offset == SAADC_TASKS_STOP:
                if value & 1:
                    self._stop()
            elif offset == SAADC_TASKS_CALIBRATEOFFSET:
                if value & 1:
                    self._calibrate()
            else:
                raise ValueError(f'saadc: write of {value:#x} to unmodeled register {offset:#05x}')
            self._update_irq()

        def _update_irq(self) -> None:
            pending = any(self.events[offset] and (self.inten >> bit) & 1 for offset, bit in SAADC_EVENT_BITS.items())
            self.IRQ.Set(Boolean(pending))

        def _require_enabled(self, task: str) -> None:
            if not self.enabled:
                raise ValueError(f'saadc: TASKS_{task} while disabled')

        def _start(self) -> None:
            self._require_enabled('START')
            buffer = (self.regs[SAADC_RESULT_PTR], self.regs[SAADC_RESULT_MAXCNT] & 0x7FFF)
            if buffer[1] == 0:
                raise ValueError('saadc: TASKS_START with RESULT.MAXCNT 0')
            if self.buffer is None:
                self._activate(buffer)
            else:
                self.next_buffer = buffer

        def _activate(self, buffer: tuple) -> None:
            self.buffer = buffer
            self.amount = 0
            self.samples_left = 1 << (self.regs[SAADC_OVERSAMPLE] & 0xF)
            self.events[SAADC_EVENTS_STARTED] = 1

        def _sample_task(self) -> None:
            self._require_enabled('SAMPLE')
            if (self.regs[SAADC_SAMPLERATE] >> 12) & 1:
                self._start_timer()
            elif self.buffer is None:
                raise ValueError('saadc: TASKS_SAMPLE with no buffer started')
            else:
                self._sample_set()

        def _stop(self) -> None:
            self._require_enabled('STOP')
            self.timer_gen += 1
            self.events[SAADC_EVENTS_STOPPED] = 1
            if self.buffer is not None:
                self.events[SAADC_EVENTS_END] = 1
                self.buffer = None
            self.next_buffer = None

        def _calibrate(self) -> None:
            self._require_enabled('CALIBRATEOFFSET')
            self.events[SAADC_EVENTS_CALIBRATEDONE] = 1

        def _start_timer(self) -> None:
            if len(self._active_channels()) > 1:
                raise ValueError('saadc: SAMPLERATE timer mode needs a single channel enabled')
            self.timer_gen += 1
            gen = self.timer_gen
            self.tick_actions[gen] = Action[TimeInterval](lambda _: self._tick(gen))
            self._schedule_tick(gen)

        def _schedule_tick(self, gen: int) -> None:
            cc = self.regs[SAADC_SAMPLERATE] & 0x7FF
            low, high = SAADC_SAMPLERATE_CC_RANGE
            if not low <= cc <= high:
                raise ValueError(f'saadc: SAMPLERATE.CC {cc} is outside {low}..{high}')
            mach.ScheduleAction(TimeInterval.FromTicks(round(cc * 1e9 / SAADC_CLOCK_HZ)), self.tick_actions[gen], None)

        def _tick(self, gen: int) -> None:
            if gen != self.timer_gen:
                del self.tick_actions[gen]
                return
            self._sample_set()
            self._update_irq()
            self._schedule_tick(gen)

        def _active_channels(self) -> list:
            return [n for n in range(SAADC_CHANNELS) if self.regs[SAADC_CH_PSELP + n * SAADC_CH_STRIDE] != SAADC_PSEL_NC]

        def _sample_set(self) -> None:
            """One SAMPLE task: a conversion on every enabled channel, in
            channel order."""
            active = self._active_channels()
            if not active:
                raise ValueError('saadc: TASKS_SAMPLE with every channel disabled')
            self.events[SAADC_EVENTS_DONE] = 1
            oversample = 1 << (self.regs[SAADC_OVERSAMPLE] & 0xF)
            for n in active:
                burst = (self.regs[SAADC_CH_CONFIG + n * SAADC_CH_STRIDE] >> 24) & 1
                if oversample > 1 and not burst:
                    if len(active) > 1:
                        raise ValueError('saadc: oversampling without burst needs a single channel enabled')
                    self.samples_left -= 1
                    if self.samples_left:
                        return
                    self.samples_left = oversample
                self._result(n, self._convert(n))

        def _convert(self, n: int) -> int:
            config = self.regs[SAADC_CH_CONFIG + n * SAADC_CH_STRIDE]
            numerator, denominator = SAADC_GAINS[(config >> 8) & 0x7]
            ref_mv = SAADC_REF_MV[(config >> 12) & 0x1]
            resolution = self.regs[SAADC_RESOLUTION] & 0x7
            if resolution >= len(SAADC_RESOLUTION_BITS):
                raise ValueError(f'saadc: RESOLUTION {resolution} is not 0..{len(SAADC_RESOLUTION_BITS) - 1}')
            bits = SAADC_RESOLUTION_BITS[resolution]
            mv = self._input_mv(self.regs[SAADC_CH_PSELP + n * SAADC_CH_STRIDE])
            if (config >> 20) & 1:
                mv -= self._input_mv(self.regs[SAADC_CH_PSELN + n * SAADC_CH_STRIDE])
                full_scale = 1 << (bits - 1)
                low, high = -full_scale, full_scale - 1
            else:
                full_scale = 1 << bits
                low, high = 0, full_scale - 1
            raw = round(mv * numerator * full_scale / (denominator * ref_mv))
            return max(low, min(high, raw))

        def _input_mv(self, psel: int) -> float:
            if SAADC_PSEL_AIN0 <= psel <= SAADC_PSEL_AIN7:
                ain = psel - SAADC_PSEL_AIN0
                if ain in self.levels:
                    return self.levels[ain]
                # No analog part sets this AIN: the input sees the pin's digital
                # level, from an output, a pull or a digital part; floating reads 0.
                return SAADC_VDD_MV if ports[0].Pins[SAADC_AIN_GPIOS[ain]].InputValue else 0
            elif psel == SAADC_PSEL_VDD:
                return SAADC_VDD_MV
            elif psel == SAADC_PSEL_VDDHDIV5:
                return SAADC_VDD_MV / 5  # VDDH is VDD on the DK (normal voltage mode)
            else:
                raise ValueError(f'saadc: conversion on PSEL {psel:#x}')

        def _result(self, n: int, raw: int) -> None:
            limit = self.regs[SAADC_CH_LIMIT + n * SAADC_CH_STRIDE]
            low, high = struct.unpack('<hh', struct.pack('<I', limit))
            if raw >= high:
                self.events[SAADC_EVENTS_CH_LIMITH + n * SAADC_EVENTS_CH_STRIDE] = 1
            if raw <= low:
                self.events[SAADC_EVENTS_CH_LIMITL + n * SAADC_EVENTS_CH_STRIDE] = 1
            self.events[SAADC_EVENTS_RESULTDONE] = 1
            if self.buffer is None:
                return  # the timer keeps converting after END; with no buffer the result has nowhere to go
            ptr, maxcnt = self.buffer
            mach.SystemBus.WriteBytes(Array[Byte](bytearray(struct.pack('<h', raw))), UInt64(ptr + 2 * self.amount))
            self.amount += 1
            if self.amount == maxcnt:
                self.events[SAADC_EVENTS_END] = 1
                self.buffer, self.next_buffer = self.next_buffer, None
                if self.buffer is not None:
                    self._activate(self.buffer)

    saadc = Saadc()
    saadc.IRQ.Connect(nvic, SAADC_IRQ)
    mach.SystemBus.Register(saadc, BusRangeRegistration(Range(SAADC_BASE, SAADC_SIZE), 0, cpu))

    class Pwm(Object, IDoubleWordPeripheral, IPeripheral):
        """The SoC's PWM0, absent from the repl. A channel reaches the
        frontend as a duty, never as edges: the pin would toggle at the PWM
        frequency, which no part samples meaningfully. A SEQSTART decodes the
        sequence buffer out of guest RAM and reports each channel's duty and
        the counter's frequency on the pin its PSEL.OUT names; STOP, a disable
        and a reset report 0, and a PSEL.OUT write moves the channel's waveform
        from the old pin to the new one. Zephyr drives the pin itself at 0 %
        and 100 % (it stops the peripheral for a constant level), so `value`
        still follows the GPIO edges."""
        __namespace__ = 'Velxio'

        def __init__(self) -> None:
            super().__init__()
            self.IRQ = GPIO()
            self.outputs = PwmOutputs()
            self.Reset()

        def Reset(self) -> None:
            self._emit_reports(self.outputs.silence())
            self.regs = dict(PWM_STORAGE_RESET)
            self.events = {offset: 0 for offset in PWM_EVENT_BITS}
            self.inten = 0
            self.enabled = False
            self.outputs = PwmOutputs()
            self._update_irq()

        def ReadDoubleWord(self, offset):
            offset = int(offset)
            if offset in self.regs:
                value = self.regs[offset]
            elif offset in self.events:
                value = self.events[offset]
            elif offset in (PWM_INTEN, PWM_INTENSET, PWM_INTENCLR):
                value = self.inten
            elif offset == PWM_ENABLE:
                value = int(self.enabled)
            elif offset in (PWM_TASKS_STOP, PWM_TASKS_NEXTSTEP):
                value = 0
            elif self._seqstart_index(offset) is not None:
                value = 0
            else:
                raise ValueError(f'pwm: read of unmodeled register {offset:#05x}')
            return UInt32(value)

        def WriteDoubleWord(self, offset, value):
            offset, value = int(offset), int(value)
            if offset in self.regs:
                if offset == PWM_SHORTS:
                    check_pwm_shorts(value)
                self.regs[offset] = value
                if PWM_PSEL_OUT <= offset < PWM_PSEL_OUT + PWM_CHANNELS * PWM_PSEL_STRIDE:
                    pin = None if value & PWM_PSEL_DISCONNECTED else value & PWM_PSEL_GPIO_MASK
                    self._emit_reports(self.outputs.route((offset - PWM_PSEL_OUT) // PWM_PSEL_STRIDE, pin))
            elif offset in self.events:
                if value == 0:
                    self.events[offset] = 0
            elif offset == PWM_INTEN:
                self.inten = value
            elif offset == PWM_INTENSET:
                self.inten |= value
            elif offset == PWM_INTENCLR:
                self.inten &= ~value
            elif offset == PWM_ENABLE:
                self.enabled = bool(value & 1)
                if not self.enabled:
                    self._emit_reports(self.outputs.silence())
            elif offset == PWM_TASKS_STOP:
                if value & 1:
                    self._stop()
            elif self._seqstart_index(offset) is not None:
                if value & 1:
                    self._seqstart(self._seqstart_index(offset))
            elif offset == PWM_TASKS_NEXTSTEP:
                raise ValueError('pwm: TASKS_NEXTSTEP is not modeled (a playback resolves inside its SEQSTART)')
            else:
                raise ValueError(f'pwm: write of {value:#x} to unmodeled register {offset:#05x}')
            self._update_irq()

        def _seqstart_index(self, offset: int):
            index = (offset - PWM_TASKS_SEQSTART) // PWM_TASKS_SEQSTART_STRIDE
            within = PWM_TASKS_SEQSTART + index * PWM_TASKS_SEQSTART_STRIDE == offset
            return index if within and 0 <= index < PWM_SEQUENCES else None

        def _seqstart(self, sequence: int) -> None:
            if not self.enabled:
                raise ValueError(f'pwm: TASKS_SEQSTART[{sequence}] while disabled')
            load = self.regs[PWM_DECODER] & 0x3
            if load != PWM_DECODER_LOAD_INDIVIDUAL:
                raise ValueError(f'pwm: DECODER.LOAD {load} is not modeled (only Individual)')
            words = self._sequence_words(sequence)
            # LOOP > 0 plays both sequences in turn and ends on SEQ[1].
            if self.regs[PWM_LOOP] & PWM_LOOP_MASK and self._sequence_words(1 - sequence) != words:
                raise ValueError('pwm: LOOP over two different sequences is not modeled')
            top = self.regs[PWM_COUNTERTOP] & PWM_COMPARE_MASK
            frequency = pwm_frequency_hz(self.regs[PWM_PRESCALER] & PWM_PRESCALER_MASK, top,
                                         self.regs[PWM_MODE] & PWM_MODE_UPDOWN_MASK)
            for channel, word in enumerate(words):
                duty = min(1.0, (word & PWM_COMPARE_MASK) / top)
                if not word & PWM_POLARITY_NORMAL:
                    duty = 1.0 - duty
                self._emit_reports(self.outputs.drive(channel, duty, frequency))
            self.events[PWM_EVENTS_SEQSTARTED + sequence * PWM_EVENTS_SEQ_STRIDE] = 1
            self.events[PWM_EVENTS_SEQEND + sequence * PWM_EVENTS_SEQ_STRIDE] = 1
            self.events[PWM_EVENTS_PWMPERIODEND] = 1
            self.events[PWM_EVENTS_LOOPSDONE] = 1

        def _sequence_words(self, sequence: int) -> tuple:
            count = self.regs[PWM_SEQ_CNT + sequence * PWM_SEQ_STRIDE]
            if count != PWM_CHANNELS:
                raise ValueError(f'pwm: SEQ[{sequence}].CNT {count} is not modeled (Individual loads {PWM_CHANNELS})')
            pointer = self.regs[PWM_SEQ_PTR + sequence * PWM_SEQ_STRIDE]
            raw = bytes(mach.SystemBus.ReadBytes(UInt64(pointer), 2 * count, True))
            return struct.unpack(f'<{count}H', raw)

        def _stop(self) -> None:
            self._emit_reports(self.outputs.silence())
            self.events[PWM_EVENTS_STOPPED] = 1

        def _emit_reports(self, reports: list) -> None:
            for pin, duty, frequency in reports:
                _emit({'type': 'pwm_duty', 'pin': pin, 'duty': duty, 'frequency': frequency, 't_ns': now_ns()})

        def _update_irq(self) -> None:
            pending = any(self.events[offset] and (self.inten >> bit) & 1
                          for offset, bit in PWM_EVENT_BITS.items())
            self.IRQ.Set(Boolean(pending))

    pwm = Pwm()
    pwm.IRQ.Connect(nvic, PWM_IRQ)
    mach.SystemBus.Register(pwm, BusRangeRegistration(Range(PWM_BASE, PWM_SIZE), 0, cpu))

    def mcu_pin(gpio: int) -> tuple:
        if not 0 <= gpio < PIN_COUNT:
            raise ValueError(f'pin {gpio} must be 0..{PIN_COUNT - 1} (port*32 + pin)')
        port, n = divmod(gpio, PINS_PER_PORT)
        pin = ports[port].Pins[n]
        if pin.Direction == output_dir:
            if pin.OutputValue:
                return (None if pin.DriveMode in open_when_high else True, None)
            return (None if pin.DriveMode in open_when_low else False, None)
        if pin.PullMode == pull_up:
            return (None, True)
        if pin.PullMode == pull_down:
            return (None, False)
        return (None, None)

    class PinWatch:
        """A local part's watched GPIOs: `refresh` runs on an edge of one of
        them and on every DIR / PIN_CNF write."""

        def __init__(self, gpios: list, changed) -> None:
            for gpio in gpios:
                if not 0 <= gpio < PIN_COUNT:
                    raise ValueError(f'pin {gpio} must be 0..{PIN_COUNT - 1} (port*32 + pin)')
            self.gpios = gpios
            self.refresh = changed

    class LocalHost:
        """embedgym_parts/registry.py's Host for the part on virtual pin `pin`: an I2C
        part sits on twi0 behind a DummyI2CSlave, an SPI part's CS is `pin`."""

        def __init__(self, pin: int) -> None:
            self.pin = pin

        def now_ns(self) -> int:
            return now_ns()

        def drive_ns(self) -> int:
            return now_ns()

        def timer(self, tick) -> ModelTimer:
            return ModelTimer(tick)

        def mcu_pin(self, gpio: int) -> tuple:
            return mcu_pin(gpio)

        def set_level(self, gpio: int, high: bool) -> None:
            set_pin(gpio, high)

        def watch(self, gpios: list, changed):
            watch = PinWatch(gpios, changed)
            pin_watchers.append(watch)
            hook_gpio_ports()

            def unwatch() -> None:
                pin_watchers.remove(watch)
                hook_gpio_ports()
            return unwatch

        def i2c_attach(self, addr: int, model) -> None:
            binding = bindings_by_addr.get(addr)
            if binding is None:
                bindings_by_addr[addr] = I2CSlaveBinding(addr, model)
            elif binding.model is None:
                binding.model = model
            else:
                raise ValueError(f'{I2C_BUS} {addr:#x} already holds {type(binding.model).__name__}')
            _log(f'{type(model).__name__} attached at {I2C_BUS} {addr:#x} (pin {self.pin})')

        def i2c_move(self, old: int, new: int) -> None:
            binding = bindings_by_addr[old]
            target = bindings_by_addr.get(new)
            if target is not None and target.model is not None:
                raise ValueError(f'{type(binding.model).__name__} moving to {I2C_BUS} {new:#x}: the address already holds a part')
            bus.internal.Unregister(binding.dummy)
            del bindings_by_addr[old]
            if target is None:
                bindings_by_addr[new] = I2CSlaveBinding(new, binding.model)
            else:
                target.model = binding.model
            _log(f'{type(binding.model).__name__} moved to {I2C_BUS} {new:#x} (pin {self.pin})')

        def i2c_detach(self, addr: int) -> None:
            # Renode keeps the dummy's name, so the address stays registered and NACKs.
            bindings_by_addr[addr].model = None

        def spi_attach(self, model) -> None:
            spi_parts[self.pin] = SpiPart(model, self.pin)
            _log(f'{type(model).__name__} attached on SPI, CS {self.pin}')

        def spi_detach(self) -> None:
            del spi_parts[self.pin]

        def connect_part_pins(self, model, fields: dict):
            return McuPins(model, fields, self, pin_drive_emitter(self.pin, _emit, now_ns)).unwatch

        def line(self, on_line):
            line = SensorLine(self.pin, on_line)
            lines[self.pin] = line
            hook_gpio_ports()
            set_pin(self.pin, True)
            return line

        def line_timing(self, sensor_type: str) -> dict:
            return LINE_TIMING[sensor_type]

        def edges(self, on_edge):
            check_gpio(self.pin)
            edge_watchers[self.pin] = on_edge

            def unwatch() -> None:
                del edge_watchers[self.pin]
            return unwatch

        def output(self, gpio: int, high: bool):
            return PartOutput(gpio, high)

        def uart(self, tx_gpio, rx_gpio, on_byte):
            return PartUart(tx_gpio, rx_gpio, on_byte)

        def on_start(self, start):
            # The time origin is the reset, before attach.
            start(now_ns())
            return lambda: None

        def warn(self, message: str) -> None:
            _log(message)

        def report(self, values: dict) -> None:
            _emit({'type': 'part_state', 'pin': self.pin, 'values': values, 't_ns': now_ns()})

    def check_gpio(gpio: int) -> None:
        if not 0 <= gpio < PIN_COUNT:
            raise ValueError(f'pin {gpio} must be 0..{PIN_COUNT - 1} (port*32 + pin)')

    class PartOutput:
        """A part's push-pull output; its later levels are scheduled on the
        machine's clock."""

        def __init__(self, gpio: int, high: bool) -> None:
            check_gpio(gpio)
            self.gpio = gpio
            self.stopped = False
            self.rise = Action[TimeInterval](lambda _: self._set(True))
            self.fall = Action[TimeInterval](lambda _: self._set(False))
            set_pin(gpio, high)

        def _set(self, high: bool) -> None:
            if not self.stopped:
                set_pin(self.gpio, high)

        def drive(self, high: bool, at_ns: int) -> None:
            if at_ns <= now_ns():
                self._set(high)
            else:
                mach.ScheduleAction(TimeInterval.FromTicks(at_ns - now_ns()), self.rise if high else self.fall, None)

        def stop(self) -> None:
            self.stopped = True

    class SensorLine:
        """One bidirectional line idling HIGH on the part's pull-up, which the
        host and the part each pull LOW; `on_line` hears the wired level. A pin
        the firmware holds as an output reads its own latch in Renode, so
        `pulling_low` is also applied to IN reads. A pull the model asks for at
        the present instant lands inside the edge hook, since a host samples a
        read slot microseconds after its falling edge; later ones are scheduled
        on the machine's clock."""

        def __init__(self, gpio: int, on_line) -> None:
            check_gpio(gpio)
            self.gpio = gpio
            self.port, self.n = divmod(gpio, PINS_PER_PORT)
            self.on_line = on_line
            self.host_low = False
            self.pulling_low = False
            self.fed_high = True
            self.stopped = False
            self.pull_low = Action[TimeInterval](lambda _: self._pull_and_feed(True))
            self.release = Action[TimeInterval](lambda _: self._pull_and_feed(False))

        def drive(self, low: bool, at_ns: int) -> None:
            delay_ns = at_ns - now_ns()
            if delay_ns <= 0:
                self.pull(low)
            else:
                mach.ScheduleAction(TimeInterval.FromTicks(delay_ns), self.pull_low if low else self.release, None)

        def pull(self, low: bool) -> None:
            self.pulling_low = low
            set_pin(self.gpio, not low)

        def _pull_and_feed(self, low: bool) -> None:
            if self.stopped:
                return
            self.pull(low)
            self.feed()

        def on_host_change(self) -> None:
            # Renode hands a pin that turns into an input the level it buffered
            # while an output, LOW unless written meanwhile.
            set_pin(self.gpio, not self.pulling_low)
            pin = ports[self.port].Pins[self.n]
            self.host_low = pin.Direction == output_dir and not pin.OutputValue and pin.DriveMode not in open_when_low
            self.feed()

        def feed(self) -> None:
            # The model may pull inside on_line, changing the level again.
            while True:
                high = not (self.host_low or self.pulling_low)
                if high == self.fed_high:
                    return
                self.fed_high = high
                self.on_line(high, now_ns())

        def stop(self) -> None:
            self.stopped = True
            del lines[self.gpio]
            hook_gpio_ports()

    def uart_framing(uart) -> dict:
        config = int(uart.ReadDoubleWord(UART_CONFIG_OFFSET))
        parity = (config >> 1) & 0x7
        if parity not in (0, 7):
            raise ValueError(f'UART CONFIG.PARITY {parity} is reserved')
        return {'baud': uart_baud(uart), 'data_bits': 8, 'parity': 'even' if parity else 'none',
                'stop_bits': 2 if config & 0x10 else 1}

    class PartUart:
        """A embedgym_parts/registry.py part's TX and RX pins on the firmware's UARTs."""

        def __init__(self, tx_gpio, rx_gpio, on_byte) -> None:
            for gpio in (tx_gpio, rx_gpio):
                if gpio is not None:
                    check_gpio(gpio)
            self.tx_gpio = tx_gpio
            self.rx_gpio = rx_gpio
            self.hand_over = on_byte
            uart_parts.append(self)

        def receiver(self):
            uart = None if self.tx_gpio is None else uart_receiving_on(self.tx_gpio)
            return None if uart is None else uart_framing(uart)

        def deliver(self, byte: int) -> None:
            uart_receiving_on(self.tx_gpio).WriteChar(byte)

        def on_byte(self, byte: int) -> None:
            index = next(i for i, pins in enumerate(uart_pins) if pins['txd'] == self.rx_gpio)
            self.hand_over(byte, uart_framing(uarts[index]))

        def stop(self) -> None:
            uart_parts.remove(self)

    def in_read_hook(port: int):
        def hook(value, offset):
            level = int(ports[port].ReadDoubleWord(GPIO_IN_OFFSET))
            for line in lines.values():
                if line.port == port and line.pulling_low:
                    level &= ~(1 << line.n)
            return UInt32(level)
        return hook

    def config_write_hook(port: int):
        """The bus calls this before the write lands. It performs the write
        itself so the frontend, the lines on the port and the watchers see the
        direction, pull and drive mode the firmware chose; the bus then repeats
        the write, which changes nothing."""
        def hook(value, offset):
            offset = int(offset)
            if offset in GPIO_DIR_OFFSETS or GPIO_PIN_CNF_OFFSET <= offset < GPIO_PIN_CNF_OFFSET + 4 * PINS_PER_PORT:
                ports[port].WriteDoubleWord(offset, value)
                emit_dir_changes()
                for line in lines.values():
                    if line.port == port:
                        line.on_host_change()
                for watcher in pin_watchers:
                    watcher.refresh()
            return value
        return hook

    # DIR through the last PIN_CNF: leaves the OUT registers and IN unhooked.
    gpio_config_range = Range(GPIO_DIR_OFFSETS[0], GPIO_PIN_CNF_OFFSET + 4 * PINS_PER_PORT - GPIO_DIR_OFFSETS[0])

    def hook_gpio_ports() -> None:
        for port, gpio_port in enumerate(ports):
            read_hook = Func[UInt32, Int64, UInt32](in_read_hook(port)) if lines else None
            mach.SystemBus.SetHookAfterPeripheralRead[UInt32](gpio_port, read_hook, Range(GPIO_IN_OFFSET, 4))
            mach.SystemBus.SetHookBeforePeripheralWrite[UInt32](
                gpio_port, Func[UInt32, Int64, UInt32](config_write_hook(port)), gpio_config_range)

    hook_gpio_ports()

    sensors: dict = {}           # virtual pin → {'type', 'local'}: a embedgym_parts/registry.py part
    bindings_by_addr: dict = {}  # a re-attach at a bound address swaps the model only

    def sensor_attach(pin: int, sensor_type: str, fields: dict) -> None:
        if sensor_type not in LOCAL_TYPES:
            raise ValueError(f'sensor_attach {sensor_type!r}: only {sorted(LOCAL_TYPES)} are modeled on {MACHINE}')
        if pin in sensors:
            sensor_detach(pin)
        sensors[pin] = {'type': sensor_type, 'local': Part(sensor_type, fields, LocalHost(pin))}

    def sensor_update(pin: int, values: dict) -> None:
        sensor = sensors.get(pin)
        if sensor is None:
            raise ValueError(f'sensor_update pin {pin}: no sensor attached')
        sensor['local'].update(values)

    def sensor_detach(pin: int) -> None:
        sensor = sensors.pop(pin, None)
        if sensor is None:
            raise ValueError(f'sensor_detach pin {pin}: no sensor attached')
        sensor['local'].detach()

    def sensor_fields(msg: dict) -> tuple:
        fields = {k: v for k, v in msg.items() if k not in ('cmd', 'sensor_type', 'pin')}
        return int(msg['pin']), str(msg['sensor_type']), fields

    for s in cfg['sensors']:
        sensor_attach(*sensor_fields(s))

    _log(f'loaded {len(cfg["firmware_b64"]) * 3 // 4} B ELF, {PIN_COUNT} pins hooked')
    booted = {'type': 'system', 'event': 'booted'}
    if ble is not None and ble.schema is not None:
        booted['peer'] = ble.schema
    _emit(booted)

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        cmd = json.loads(raw)
        c = cmd['cmd']
        if c == 'run_to':
            run_to(int(cmd['t_ns']))
        elif c == 'run_to_app_start':
            run_to_app_start()
        elif c == 'sync':
            _emit({'type': 'sync_done', 'id': int(cmd['id'])})
        elif c == 'get_time':
            _emit({'type': 'time', 't_ns': now_ns()})
        elif c == 'set_pin':
            if 'delay_ns' in cmd:
                set_pin_after(int(cmd['pin']), bool(cmd['value']), int(cmd['delay_ns']))
            else:
                set_pin(int(cmd['pin']), bool(cmd['value']))
        elif c == 'uart_send':
            uart_send(int(cmd['uart']), cmd['data'])
        elif c == 'set_adc':
            saadc.set_level(int(cmd['channel']), int(cmd['millivolts']))
        elif c == 'sensor_attach':
            sensor_attach(*sensor_fields(cmd))
        elif c == 'sensor_update':
            sensor_update(int(cmd['pin']), {k: v for k, v in cmd.items() if k not in ('cmd', 'pin')})
        elif c == 'sensor_detach':
            sensor_detach(int(cmd['pin']))
        elif c == 'peer_call':
            if ble is None:
                raise ValueError('peer_call: the config has no "ble"')
            request = int(cmd['id'])
            try:
                ble.peer_call(str(cmd['name']))
            except PeerError as exc:
                _emit({'type': 'peer_result', 'id': request, 'ok': False, 'error': str(exc)})
            else:
                _emit({'type': 'peer_result', 'id': request, 'ok': True})
        elif c == 'peer_state':
            if ble is None:
                raise ValueError('peer_state: the config has no "ble"')
            request = int(cmd['id'])
            try:
                state = ble.peer_state()
            except PeerError as exc:
                _emit({'type': 'peer_state', 'id': request, 'error': str(exc)})
            else:
                _emit({'type': 'peer_state', 'id': request, 'state': state})
        elif c == 'watch_pins':
            gpio_reports.watch(cmd['pins'])
        elif c == 'stop':
            break
        else:
            raise ValueError(f'unknown command {c!r}')

    os._exit(0)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        _log(traceback.format_exc())
        _emit({'type': 'error', 'message': f'{type(exc).__name__}: {exc}'})
        os._exit(1)
