// Runs the part models in parts/embedgym_parts/ in the page, on Pyodide,
// so an in-browser CPU calls them synchronously as the backend workers do.
// AVRSimulator is embedgym_parts/registry.py's host here, as the workers are there.
import type { PyodideInterface } from 'pyodide';
import type { PyCallable, PyProxy } from 'pyodide/ffi';
import type { I2CDevice } from '../I2CBusManager';
import type { PinDrive } from '../PhysicalPinDrives';

/** Parts whose AVR model is embedgym_parts/registry.py's; the rest still run a TS model. */
export const AVR_LOCAL_PARTS: ReadonlySet<string> = new Set([
  'amg8833', 'bme280', 'dht11', 'drv2605l', 'ds1307', 'ds18b20', 'hc-sr04', 'hm10', 'hmc5883l', 'ky-040', 'ltr390', 'max17048',
  'max32664', 'membrane-keypad', 'mlx90614', 'mpr121', 'mpu6050', 'pa1616s', 'pir-motion-sensor', 'pmsa003i', 'sgp40',
  'shock-sensor', 'vl53l0x',
]);

let pyodide: PyodideInterface | null = null;
let loading: Promise<void> | null = null;

export function pythonModelsLoaded(): boolean {
  return pyodide !== null;
}

export function loadPythonModels(): Promise<void> {
  loading ??= load();
  return loading;
}

async function load(): Promise<void> {
  const { loadPyodide } = await import('pyodide');
  const py = await loadPyodide();
  const sources = import.meta.glob<string>('@parts/embedgym_parts/**/*.py', {
    query: '?raw',
    import: 'default',
  });
  if (Object.keys(sources).length === 0) throw new Error('the build has no parts/embedgym_parts sources');
  for (const [file, read] of Object.entries(sources)) {
    const path = `/home/pyodide/${file.slice(file.indexOf('/embedgym_parts/') + 1)}`;
    py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    py.FS.writeFile(path, await read());
  }
  pyodide = py;
}

function python(): PyodideInterface {
  if (!pyodide) throw new Error('the Python part models are not loaded');
  return pyodide;
}

/** Runs a call into a Python model; its ValueError becomes the plain Error a part throws to reject the firmware. */
export function callPython<T>(call: () => T): T {
  try {
    return call();
  } catch (err) {
    if (pyodide && err instanceof pyodide.ffi.PythonError && err.type === 'ValueError') {
      const marker = 'ValueError: ';
      throw new Error(err.message.slice(err.message.lastIndexOf(marker) + marker.length).trimEnd());
    }
    throw err;
  }
}

// The picsimlab I2C events of embedgym_parts/i2c/protocol.py.
const I2C_START_RECV = 0x00;
const I2C_START_SEND = 0x01;
const I2C_FINISH = 0x03;
const I2C_WRITE = 0x05;
const I2C_READ = 0x06;

/** An I2C slave model's `handle_event` on the AVR bus. */
export class PythonI2CDevice implements I2CDevice {
  readonly address: number;
  private readonly handleEvent: (event: number) => number;

  constructor(address: number, handleEvent: (event: number) => number) {
    this.address = address;
    this.handleEvent = handleEvent;
  }

  acknowledgeAddress(write: boolean): boolean {
    return this.event(write ? I2C_START_SEND : I2C_START_RECV) === 0;
  }

  writeByte(value: number): boolean {
    return this.event((value << 8) | I2C_WRITE) === 0;
  }

  readByte(): number {
    return this.event(I2C_READ);
  }

  stop(): void {
    this.event(I2C_FINISH);
  }

  private event(event: number): number {
    return callPython(() => this.handleEvent(event));
  }
}

type PinMode = 'output-low' | 'output-high' | 'input' | 'input-pullup';

/** What a local part needs from the AVR simulator. */
export interface LocalPartSimulator {
  readonly boardVariant: 'uno' | 'mega' | 'tiny85';
  getClockHz(): number;
  getCurrentCycles(): number;
  scheduleClockEvent(callback: () => void, cyclesFromNow: number): void;
  getPinMode(pin: number): PinMode;
  setPinState(pin: number, state: boolean): void;
  onLineChange(pin: number, cb: (high: boolean) => void): (() => void) | null;
  onPinModeChange(pin: number, cb: (mode: PinMode) => void): (() => void) | null;
  addI2CDevice(device: I2CDevice): void;
  removeI2CDevice(address: number): void;
  getI2CDevice(address: number): I2CDevice | undefined;
  addSpiDevice(device: { csPin: number; onTransfer(byte: number): number }): void;
  removeSpiDevice(csPin: number): void;
  pinManager: { onPinChange(pin: number, cb: (pin: number, high: boolean) => void): () => void };
  usart1: { rxEnable: boolean; writeByte(value: number, immediately?: boolean): boolean | undefined } | null;
  onSerial1Transmit: ((byte: number) => void) | null;
  onSerial1Read: (() => void) | null;
  getUsart1Registers(): { status: number; controlB: number; controlC: number; ubrr: number };
  reportPartState(pin: number, values: Record<string, unknown>): void;
}

export interface LocalPart {
  update(values: Record<string, unknown>): void;
  detach(): void;
}

/** A model's own pins on the circuit, which its frontend part resolves. */
export interface LocalPartPins {
  /** The model's own drive on a part pin, null while it does not drive it. */
  drive(partPin: string, drive: PinDrive | null): void;
  voltage(partPin: string): number | null;
  /** Calls `changed` after a pin's voltage may have changed; returns the unwatch. */
  watch(changed: () => void): () => void;
}

/**
 * embedgym_parts/registry.py's Part for the part registered at `pin`, with the AVR as
 * its Host. The model's clock is the CPU's cycles in ns, rounded down; an
 * event due at t ns runs at the first cycle at or after t. Python's None is
 * JS undefined here: Pyodide turns JS null into jsnull, not None, so the props
 * and values sent in have their nulls made undefined.
 */
export function attachLocalPart(
  sim: LocalPartSimulator, type: string, pin: number, props: Record<string, unknown>, partPins?: LocalPartPins,
): LocalPart {
  const py = python();
  const nsPerCycle = 1e9 / sim.getClockHz();
  const nowNs = () => Math.floor(sim.getCurrentCycles() * nsPerCycle);
  const held: PyProxy[] = [];
  const hold = <T extends PyProxy>(proxy: T): T => {
    held.push(proxy);
    return proxy;
  };
  // Python's arguments to a host call are released when it returns.
  const keep = (proxy: PyProxy): PyCallable => hold(proxy.copy()) as PyCallable;
  const handlers = new Map<number, (event: number) => number>();
  let spiOff: (() => void) | null = null;
  let stopped = false;
  // Runs `run` at the first cycle at or after `atNs`, now if that has passed.
  const at = (atNs: number, run: () => void) => {
    const delay = Math.ceil(atNs / nsPerCycle) - sim.getCurrentCycles();
    if (delay <= 0) run();
    else sim.scheduleClockEvent(() => { if (!stopped) run(); }, delay);
  };

  const host = {
    pin,
    now_ns: nowNs,
    drive_ns: nowNs,
    timer: (tick: PyProxy) => {
      const run = keep(tick);
      let generation = 0;
      return {
        arm: (dueNs: number) => {
          const armed = ++generation;
          const delay = Math.max(1, Math.ceil(dueNs / nsPerCycle) - sim.getCurrentCycles());
          sim.scheduleClockEvent(() => {
            if (!stopped && armed === generation) callPython(() => run(nowNs()));
          }, delay);
        },
        stop: () => { generation++; },
      };
    },
    mcu_pin: (gpio: number) => {
      const mode = sim.getPinMode(gpio);
      if (mode === 'output-high') return [true, undefined];
      if (mode === 'output-low') return [false, undefined];
      if (mode === 'input-pullup') return [undefined, true];
      if (mode === 'input') return [undefined, undefined];
      throw new Error(`${type}: unknown pin mode ${mode}`);
    },
    set_level: (gpio: number, high: boolean) => sim.setPinState(gpio, high),
    watch: (gpios: PyProxy, changed: PyProxy) => {
      const run = keep(changed);
      const offs = (gpios.toJs() as number[]).map((gpio) => {
        const off = sim.onPinModeChange(gpio, () => { if (!stopped) callPython(() => run()); });
        if (off === null) throw new Error(`${type}: pin ${gpio} is not a GPIO`);
        return off;
      });
      return () => offs.forEach((off) => off());
    },
    i2c_attach: (addr: number, model: PyProxy) => {
      const handler = hold(keep(model).handle_event as PyCallable);
      addI2C(addr, (event) => handler(event));
    },
    i2c_move: (oldAddr: number, newAddr: number) => {
      const handler = handlers.get(oldAddr)!;
      host.i2c_detach(oldAddr);
      addI2C(newAddr, handler);
    },
    i2c_detach: (addr: number) => {
      sim.removeI2CDevice(addr);
      handlers.delete(addr);
    },
    spi_attach: (model: PyProxy) => {
      const slave = keep(model);
      const transfer = hold(slave.spi_transfer as PyCallable);
      const deselect = hold(slave.spi_deselect as PyCallable);
      // The AVR selects a SPI device by its CS pin's PORT level; that level rising deselects it.
      sim.addSpiDevice({ csPin: pin, onTransfer: (byte) => callPython(() => transfer(byte)) });
      spiOff = sim.pinManager.onPinChange(pin, (_, high) => {
        if (!stopped && high) callPython(() => deselect());
      });
    },
    spi_detach: () => {
      sim.removeSpiDevice(pin);
      spiOff!();
    },
    connect_part_pins: (model: PyProxy) => {
      if (partPins === undefined) throw new Error(`${type}: its part gave the AVR no pin network`);
      const kept = keep(model);
      const changed = hold(kept.pins_changed as PyCallable);
      kept.on_pin_drive = (partPin: string, drive: PyProxy | undefined) => partPins.drive(partPin,
        drive === undefined ? null : drive.toJs({ dict_converter: Object.fromEntries }) as PinDrive);
      kept.pin_voltage = (partPin: string) => partPins.voltage(partPin) ?? undefined;
      return partPins.watch(() => { if (!stopped) callPython(() => changed()); });
    },
    // The PIN register is the wired level: the firmware's drive, else the
    // part's, whose idle HIGH is the pull-up. A change the model causes inside
    // on_line reaches it after that call returns.
    line: (onLine: PyProxy) => {
      const feed = keep(onLine);
      let level = true;
      let fed = true;
      let feeding = false;
      const off = sim.onLineChange(pin, (high) => {
        level = high;
        if (stopped || feeding) return;
        feeding = true;
        while (level !== fed) {
          fed = level;
          const now = fed;
          callPython(() => feed(now, nowNs()));
        }
        feeding = false;
      });
      if (off === null) throw new Error(`${type}: pin ${pin} has no line-level events on this board`);
      sim.setPinState(pin, true);
      return {
        drive: (low: boolean, atNs: number) => at(atNs, () => sim.setPinState(pin, !low)),
        stop: () => {
          off();
          sim.setPinState(pin, true);
        },
      };
    },
    // A PyProxy returned to Python is destroyed there once unwrapped.
    line_timing: () => py.toPy({}) as PyProxy,
    edges: (onEdge: PyProxy) => {
      const run = keep(onEdge);
      return sim.pinManager.onPinChange(pin, (_, high) => {
        if (!stopped) callPython(() => run(high, nowNs()));
      });
    },
    output: (gpio: number, high: boolean) => {
      sim.setPinState(gpio, high);
      return {
        drive: (level: boolean, atNs: number) => at(atNs, () => sim.setPinState(gpio, level)),
        // Its pending levels drop with the part: `at` skips them once stopped.
        stop: () => {},
      };
    },
    // The Mega's USART1 is its only UART for a part: its TX on RX1 (pin 19),
    // its RX on TX1 (pin 18). The Uno has none for a part, so the part drives
    // and samples plain GPIOs, which the firmware serves with a software UART.
    uart: (txGpio: number | undefined, rxGpio: number | undefined, onByte: PyProxy) => {
      if (sim.boardVariant === 'uno') {
        if ([txGpio, rxGpio].some((gpio) => gpio !== undefined && gpio <= 1)) {
          throw new Error(`${type}: Uno D0/D1 belong to the console USART; wire TX/RX to other GPIOs`);
        }
        return undefined;
      }
      const usart = sim.usart1;
      if (usart === null) throw new Error(`${type}: this board has no USART1 (TX→19, RX←18 on a Mega)`);
      if ((txGpio !== undefined && txGpio !== 19) || (rxGpio !== undefined && rxGpio !== 18)) {
        throw new Error(`${type}: on the AVR its TX wires to pin 19 (RX1) and its RX to pin 18 (TX1)`);
      }
      if (rxGpio !== undefined) {
        if (sim.onSerial1Transmit !== null) throw new Error(`${type}: USART1 already holds a part`);
        const hand = keep(onByte);
        sim.onSerial1Transmit = (byte) => {
          if (stopped) return;
          const framing = usart1Framing();
          try {
            callPython(() => hand(byte, framing));
          } finally {
            framing.destroy();
          }
        };
      }
      // The Mega's receive buffer is UDR and one byte behind it (avr8js keeps
      // only UDR); a byte arriving with both full is overrun and lost.
      let behind: number | null = null;
      if (txGpio !== undefined) {
        sim.onSerial1Read = () => {
          if (behind === null) return;
          usart.writeByte(behind, true);
          behind = null;
        };
      }
      return {
        receiver: () => (txGpio !== undefined && usart.rxEnable ? usart1Framing() : undefined),
        deliver: (byte: number) => {
          if (!(sim.getUsart1Registers().status & 0x80)) usart.writeByte(byte, true);
          else if (behind === null) behind = byte;
        },
        stop: () => {
          if (rxGpio !== undefined) sim.onSerial1Transmit = null;
          if (txGpio !== undefined) sim.onSerial1Read = null;
        },
      };
    },
    // The AVR's time origin is its reset, before any part attaches.
    on_start: (start: PyCallable) => {
      start(nowNs());
      return () => {};
    },
    warn: (message: string) => console.warn(message),
    report: (values: PyProxy) => sim.reportPartState(pin, values.toJs({ dict_converter: Object.fromEntries })),
  };

  // embedgym_parts/uart.py's framing of USART1 as a new Python dict; one returned to
  // Python is destroyed there once unwrapped.
  function usart1Framing(): PyProxy {
    const { status, controlB, controlC, ubrr } = sim.getUsart1Registers();
    if ((controlB & 4) !== 0 || (controlC & 0xc0) !== 0 || (controlC & 6) < 4 || (controlC & 0x30) === 0x10) {
      throw new Error(`${type}: USART1 runs asynchronous seven- or eight-bit frames only`);
    }
    const parity = controlC & 0x30;
    const framing = {
      baud: sim.getClockHz() / ((ubrr + 1) * ((status & 2) !== 0 ? 8 : 16)),
      data_bits: (controlC & 6) === 6 ? 8 : 7,
      parity: parity === 0 ? 'none' : parity === 0x20 ? 'even' : 'odd',
      stop_bits: (controlC & 8) !== 0 ? 2 : 1,
    };
    return py.toPy(framing) as PyProxy;
  }

  function addI2C(addr: number, handler: (event: number) => number): void {
    // The store puts upstream's default devices (a DS1307 at 0x68, …) on every
    // AVR bus; a wired part takes the address over, as upstream parts do.
    if (sim.getI2CDevice(addr) instanceof PythonI2CDevice) {
      throw new Error(`${type}: I2C address 0x${addr.toString(16)} already holds a part`);
    }
    handlers.set(addr, handler);
    sim.addI2CDevice(new PythonI2CDevice(addr, handler));
  }

  const withPy = <T>(value: unknown, call: (arg: PyProxy) => T): T => {
    const arg = py.toPy(noNulls(value)) as PyProxy;
    try {
      return callPython(() => call(arg));
    } finally {
      arg.destroy();
    }
  };
  const registry = py.pyimport('embedgym_parts.registry');
  const part = withPy(props, (fields) => hold(registry.Part(type, fields, host)));
  registry.destroy();
  const update = hold(part.update as PyCallable);
  const detach = hold(part.detach as PyCallable);
  return {
    update: (values) => withPy(values, (arg) => update(arg)),
    detach: () => {
      callPython(() => detach());
      stopped = true;
      for (const proxy of held) proxy.destroy();
    },
  };
}

function noNulls(value: unknown): unknown {
  if (value === null) return undefined;
  if (Array.isArray(value)) return value.map(noNulls);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value as object).map(([key, item]) => [key, noNulls(item)]));
  return value;
}
