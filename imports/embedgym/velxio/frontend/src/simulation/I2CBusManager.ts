/**
 * I2C Bus Manager — virtual I2C bus shared between an MCU peripheral
 * (avr8js AVRTWI or rp2040js RPI2C) and a set of JavaScript virtual
 * devices, with optional cross-board bridging for multi-board sims.
 *
 * Each device registers at a 7-bit I2C address. When the Arduino sketch
 * does Wire.beginTransmission(addr) / Wire.requestFrom(addr, ...), the
 * MCU peripheral's event handler routes events to the matching virtual
 * device on the LOCAL bus, OR — if a bridge to another board's bus is
 * installed and the address is registered THERE — to the remote device.
 *
 * Bridges are installed by Interconnect when both SDA and SCL of two
 * boards are wired together.  This lets two physical-style boards
 * exchange I2C transactions without requiring slave-mode emulation
 * inside avr8js / rp2040js (neither library supports it natively).
 */

import type { AVRTWI, TWIEventHandler } from 'avr8js';

// ── Virtual I2C device interface ────────────────────────────────────────────

export interface I2CDevice {
  /** 7-bit I2C address (e.g. 0x27 for PCF8574 LCD backpack, 0x3C for SSD1306) */
  address: number;
  /** Optional address ACK for a device whose own supply can be disconnected. */
  acknowledgeAddress?(write: boolean): boolean;
  /** Called when master sends a byte after addressing this device for write */
  writeByte(value: number): boolean; // return true for ACK
  /** Called when master requests a byte from this device (read mode) */
  readByte(): number;
  /** Optional: called when the master addresses this device (a START or repeated START) */
  start?(): void;
  /** Optional: called on STOP condition */
  stop?(): void;
  /**
   * Optional snapshot of the device's 256-byte register state.  Used by
   * the cross-board I2C proxy path (Interconnect → Esp32Bridge) to mirror
   * the device into a backend `ProxySlave` so ESP32 firmware running in
   * QEMU can read it synchronously.  Devices that don't have a register
   * map (write-only sinks, time-based responders) can omit this.
   */
  dumpRegisters?(): Uint8Array;
}

/**
 * Minimal contract the I2C bus needs from the MCU peripheral that is
 * driving it as master.  Both avr8js AVRTWI and rp2040js RPI2C
 * implement this shape verbatim.
 */
export interface I2CMaster {
  completeStart(): void;
  completeStop(): void;
  completeConnect(ack: boolean): void;
  completeWrite(ack: boolean): void;
  completeRead(value: number): void;
}

// ── I2C Bus Manager (implements TWIEventHandler for avr8js) ────────────────

export class I2CBusManager implements TWIEventHandler {
  private devices: Map<number, I2CDevice> = new Map();
  private activeDevice: I2CDevice | null = null;

  /** Peer buses that this bus can forward transactions to when the requested address is not local. */
  private bridges: I2CBusManager[] = [];
  /** When the master-side transaction was routed to a peer, this holds it. */
  private activeExternal: I2CBusManager | null = null;
  /** When this bus is acting as the target of an external peer's master, this holds the addressed device. */
  private externalActiveDevice: I2CDevice | null = null;

  /**
   * Construct a bus bound to an `I2CMaster`.  For backward
   * compatibility, if the master has a settable `eventHandler`
   * property (the AVRTWI shape), it is wired to `this` automatically
   * so existing AVRSimulator code continues to work unchanged.  For
   * peripherals with per-callback wiring (RPI2C), the caller is
   * responsible for routing each master event into the bus's methods.
   */
  private master: I2CMaster;

  constructor(master: I2CMaster) {
    this.master = master;
    this.bindEventHandler(master);
  }

  private bindEventHandler(master: I2CMaster): void {
    if (
      master !== null &&
      typeof master === 'object' &&
      'eventHandler' in (master as object)
    ) {
      try {
        (master as unknown as { eventHandler: TWIEventHandler }).eventHandler = this;
      } catch {
        /* setter rejected — caller will wire events manually */
      }
    }
  }

  /**
   * Swap the master peripheral this bus drives.  Used when the
   * I2CBusManager is constructed early (so cross-board bridges and
   * device registration can happen before firmware loads) and the
   * real MCU peripheral becomes available later (e.g. after loadHex).
   * Local devices and bridges are preserved.
   */
  attachMaster(master: I2CMaster): void {
    this.master = master;
    this.bindEventHandler(master);
  }

  /** Backward-compat accessor for the underlying AVRTWI, when constructed from one. */
  get twi(): AVRTWI {
    return this.master as AVRTWI;
  }

  /** Register a virtual I2C device on the bus */
  addDevice(device: I2CDevice): void {
    this.devices.set(device.address, device);
  }

  /** Remove a device by address */
  removeDevice(address: number): void {
    this.devices.delete(address);
  }

  /**
   * Snapshot of currently-registered local devices.  Used by Interconnect
   * to enumerate which addresses to mirror as proxies on a bridged ESP32.
   */
  listDevices(): I2CDevice[] {
    return Array.from(this.devices.values());
  }

  /**
   * Read-only view of bridges currently attached to this bus.  Used by
   * the cross-board proxy sync to walk transitive peers (BFS).  Not
   * meant for mutation — call {@link attachBridge} / {@link detachBridge}.
   */
  getBridges(): readonly I2CBusManager[] {
    return this.bridges;
  }

  // ── Cross-board bridging ────────────────────────────────────────────────

  /**
   * Install a peer bus that this bus will forward unresolved master
   * transactions to.  The pair is one-directional — to make traffic
   * flow in both directions, call attachBridge symmetrically on both
   * buses.  Idempotent.
   */
  attachBridge(peer: I2CBusManager): void {
    if (peer === this) return;
    if (!this.bridges.includes(peer)) this.bridges.push(peer);
  }

  /** Detach a previously-installed peer bus. */
  detachBridge(peer: I2CBusManager): void {
    this.bridges = this.bridges.filter((b) => b !== peer);
    if (this.activeExternal === peer) this.activeExternal = null;
  }

  /**
   * Whether this bus is currently acting as a slave to an external
   * master.  Exposed for diagnostics + tests.
   */
  isHandlingExternal(): boolean {
    return this.externalActiveDevice !== null;
  }

  // ── TWIEventHandler implementation (master-side events from the local MCU) ──

  start(_repeated: boolean): void {
    this.master.completeStart();
  }

  stop(): void {
    if (this.activeExternal) {
      this.activeExternal.handleExternalStop();
      this.activeExternal = null;
    } else if (this.activeDevice?.stop) {
      this.activeDevice.stop();
    }
    this.activeDevice = null;
    this.master.completeStop();
  }

  connectToSlave(addr: number, write: boolean): void {
    // 1. Local devices win — fastest path and what single-board sketches expect.
    const local = this.devices.get(addr);
    if (local && local.acknowledgeAddress?.(write) !== false) {
      this.activeDevice = local;
      this.activeExternal = null;
      local.start?.();
      this.master.completeConnect(true);
      return;
    }
    // 2. Walk the bridge graph (BFS) until a peer ACKs `addr`.  The
    //    visited Set starts with `this` so we don't bounce back into
    //    ourselves through a peer that has us in its own bridge list.
    //    Each peer recurses into its own bridges via
    //    `handleExternalConnect`, also passing visited.
    const visited = new Set<I2CBusManager>([this]);
    for (const bridge of this.bridges) {
      if (visited.has(bridge)) continue;
      if (bridge.handleExternalConnect(addr, write, visited)) {
        this.activeExternal = bridge;
        this.activeDevice = null;
        this.master.completeConnect(true);
        return;
      }
    }
    // 3. NACK — no device anywhere in the topology knows this address.
    this.activeDevice = null;
    this.activeExternal = null;
    this.master.completeConnect(false);
  }

  writeByte(value: number): void {
    if (this.activeDevice) {
      this.master.completeWrite(this.activeDevice.writeByte(value));
    } else if (this.activeExternal) {
      this.master.completeWrite(this.activeExternal.handleExternalWrite(value));
    } else {
      this.master.completeWrite(false);
    }
  }

  readByte(_ack: boolean): void {
    if (this.activeDevice) {
      this.master.completeRead(this.activeDevice.readByte());
    } else if (this.activeExternal) {
      this.master.completeRead(this.activeExternal.handleExternalRead());
    } else {
      this.master.completeRead(0xff);
    }
  }

  // ── External-master inbound handlers (called by a bridged peer bus) ────

  /**
   * Attempt to address `addr` on behalf of an external master.  Returns
   * true when SOMEONE in the reachable bridge graph has a device at the
   * address, false otherwise (NACK).
   *
   * The `visited` Set tracks buses already consulted so we never loop
   * back through cycles in the bridge graph.  When the device is on a
   * deeper hop (e.g. A→B→C with the device on C), this bus simply
   * delegates: it records the bridge that resolved the address as its
   * `externalActiveDevice`-proxy via a forwarding device shim, so the
   * subsequent write/read/stop calls walk the same chain.
   */
  handleExternalConnect(addr: number, write: boolean, visited?: Set<I2CBusManager>): boolean {
    const v = visited ?? new Set<I2CBusManager>();
    if (v.has(this)) return false;
    v.add(this);

    // First try local devices.
    const local = this.devices.get(addr);
    this.externalActiveDevice = null;
    if (local && local.acknowledgeAddress?.(write) !== false) {
      this.externalActiveDevice = local;
      local.start?.();
      return true;
    }
    // Then recurse into peers (BFS).  If one of them ACKs, install a
    // forwarder so this bus's read/write/stop calls delegate down the
    // chain transparently.
    for (const bridge of this.bridges) {
      if (v.has(bridge)) continue;
      if (bridge.handleExternalConnect(addr, write, v)) {
        this.externalActiveDevice = createForwarderDevice(addr, bridge);
        return true;
      }
    }
    return false;
  }

  /** External master is sending a byte to the previously-addressed device. */
  handleExternalWrite(value: number): boolean {
    return this.externalActiveDevice?.writeByte(value) ?? false;
  }

  /** External master is requesting the next byte from the previously-addressed device. */
  handleExternalRead(): number {
    return this.externalActiveDevice?.readByte() ?? 0xff;
  }

  /** External master issued STOP — release the active device and call its lifecycle hook. */
  handleExternalStop(): void {
    this.externalActiveDevice?.stop?.();
    this.externalActiveDevice = null;
  }
}

/**
 * A no-op `I2CMaster` used as a placeholder before the real MCU
 * peripheral has been constructed.  Lets `I2CBusManager` be created
 * up-front so cross-board bridges and device registrations can land
 * before firmware loads, then swapped to the real peripheral via
 * `attachMaster()`.
 */
export function nullI2CMaster(): I2CMaster {
  return {
    completeStart() {},
    completeStop() {},
    completeConnect(_ack: boolean) {},
    completeWrite(_ack: boolean) {},
    completeRead(_value: number) {},
  };
}

/**
 * Internal: build a transparent `I2CDevice` shim that forwards every
 * write/read/stop down the bridge chain to a peer bus.  Used by
 * `handleExternalConnect` when the requested address resolves to a
 * device living two or more hops away — the intermediate bus stores
 * one of these shims as its `externalActiveDevice` so the existing
 * `handleExternalWrite/Read/Stop` machinery routes through without
 * needing per-method visited tracking.
 */
function createForwarderDevice(addr: number, downstream: I2CBusManager): I2CDevice {
  return {
    address: addr,
    writeByte(value: number): boolean {
      return downstream.handleExternalWrite(value);
    },
    readByte(): number {
      return downstream.handleExternalRead();
    },
    stop(): void {
      downstream.handleExternalStop();
    },
  };
}

/**
 * Wire a non-AVR I2C master (e.g. rp2040js RPI2C) into an
 * `I2CBusManager`.  Returns the bus, with the master peripheral's
 * `onStart` / `onConnect` / `onWriteByte` / `onReadByte` / `onStop`
 * callbacks routed to `bus.start` etc.  Matches the per-callback
 * pattern RPI2C uses (it does not have a single `eventHandler`).
 */
export function wireRpI2cToBus(
  master: I2CMaster & {
    onStart?: () => void;
    onConnect?: (address: number, mode?: number) => void;
    onWriteByte?: (value: number) => void;
    onReadByte?: (ack?: boolean) => void;
    onStop?: () => void;
  },
  bus: I2CBusManager,
): void {
  master.onStart = () => bus.start(false);
  master.onConnect = (addr: number, mode?: number) =>
    bus.connectToSlave(addr, mode === undefined ? true : mode === 0);
  master.onWriteByte = (v: number) => bus.writeByte(v);
  master.onReadByte = (ack?: boolean) => bus.readByte(ack ?? true);
  master.onStop = () => bus.stop();
}

// ── Built-in virtual I2C devices ───────────────────────────────────────────

/**
 * Generic I2C memory / register device.
 * Emulates a device with 256 byte registers.
 * First write byte = register address, subsequent bytes = data.
 * Reads return register contents sequentially.
 *
 * Used to test I2C communication without a specific device implementation.
 */
export class I2CMemoryDevice implements I2CDevice {
  public registers = new Uint8Array(256);
  private regPointer = 0;
  private firstByte = true;

  /** Callback fired whenever a register is written */
  public onRegisterWrite: ((reg: number, value: number) => void) | null = null;
  public address: number;

  constructor(address: number) {
    this.address = address;
  }

  writeByte(value: number): boolean {
    if (this.firstByte) {
      this.regPointer = value;
      this.firstByte = false;
    } else {
      this.registers[this.regPointer] = value;
      if (this.onRegisterWrite) {
        this.onRegisterWrite(this.regPointer, value);
      }
      this.regPointer = (this.regPointer + 1) & 0xff;
    }
    return true; // ACK
  }

  readByte(): number {
    const value = this.registers[this.regPointer];
    this.regPointer = (this.regPointer + 1) & 0xff;
    return value;
  }

  stop(): void {
    this.firstByte = true;
  }

  /** Return the full 256-byte register snapshot for cross-board proxying. */
  dumpRegisters(): Uint8Array {
    return new Uint8Array(this.registers);
  }
}

const DS1307_REG_SECONDS = 0x00;
const DS1307_REG_HOURS = 0x02;
const DS1307_REG_DAY = 0x03;
const DS1307_REG_CONTROL = 0x07;
const DS1307_REG_COUNT = 0x40;
const DS1307_CLOCK_HALT = 0x80;
const DS1307_HOUR_12 = 0x40;
const DS1307_PM = 0x20;
/** OUT, SQWE, RS1, RS0. */
const DS1307_CONTROL_BITS = 0x93;
/** The bits of seconds..year that hold the BCD value and its range; hours depends on its 12/24-hour bit. */
const DS1307_FIELDS: ([string, number, number, number] | null)[] = [
  ['seconds', 0x7f, 0, 59],
  ['minutes', 0x7f, 0, 59],
  null,
  ['day', 0x07, 0, 7],
  ['date', 0x3f, 1, 31],
  ['month', 0x1f, 1, 12],
  ['year', 0xff, 0, 99],
];

function toBcd(n: number): number {
  return (Math.floor(n / 10) << 4) | n % 10;
}

function fromBcd(b: number): number {
  return (b >> 4) * 10 + (b & 0x0f);
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, '0');
}

/** The part's leap-year rule (valid through 2100): every year divisible by 4. */
function ds1307DaysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * Virtual DS1307 RTC (I2C address 0x68) — the datasheet's 64-byte register
 * file: seconds..year in BCD at 0x00–0x06, the control register at 0x07 (OUT,
 * SQWE, RS1:0 stored and read back; the SQW/OUT pin is not driven), 56 bytes
 * of RAM at 0x08–0x3F; the pointer wraps from 0x3F to 0x00. The first
 * application of power loads 01/01/00, day 01, 00:00:00 with the clock-halt
 * (CH) bit set and control 0x03; RAM reads 0x00 until written.
 *
 * While CH (bit 7 of seconds) is clear the clock counts whole seconds of the
 * injected `nowSeconds` source (the ds1307 part injects the CPU cycle clock),
 * carrying through minutes, hours in the 12- or 24-hour mode that bit 6 of
 * the hours register selects (bit 5 = PM in 12-hour mode), the day of week (a
 * user counter, 7 wraps to 1) and the date, month and year, every fourth year
 * a leap year. Each written byte lands at once; writing the seconds register
 * restarts the second. A transaction (from its START or repeated START)
 * latches the time registers at its first time byte read, as the chip's
 * secondary buffers do at the START, so a burst never tears across a second.
 * setEpoch() is the part's `set <role>.epoch`.
 *
 * An illogical time or date is undefined on the part, so a time register
 * write outside its BCD range throws, as does counting on from a date past
 * the end of its month. A register address past 0x3F throws.
 *
 * Mirrors parts/embedgym_parts/i2c/ds1307.py.
 */
export class VirtualDS1307 implements I2CDevice {
  public address = 0x68;
  private readonly regs = new Uint8Array(DS1307_REG_COUNT);
  private regPointer = 0;
  private firstByte = true;
  /** The divider chain restarted at secondOrigin; secondsCounted of the whole seconds since then are in the registers. */
  private secondOrigin = 0;
  private secondsCounted = 0;
  private latched: Uint8Array | null = null;
  private readonly nowSeconds: () => number;

  constructor(nowSeconds: () => number = () => performance.now() / 1000) {
    this.nowSeconds = nowSeconds;
    this.regs.set([DS1307_CLOCK_HALT, 0x00, 0x00, 0x01, 0x01, 0x01, 0x00, 0x03]);
  }

  // ── Timekeeping ─────────────────────────────────────────────────────────

  private sync(now: number): void {
    if (this.regs[DS1307_REG_SECONDS] & DS1307_CLOCK_HALT) return;
    const elapsed = Math.floor(now - this.secondOrigin);
    if (elapsed <= this.secondsCounted) return;
    for (let i = this.secondsCounted; i < elapsed; i++) this.tick();
    this.secondsCounted = elapsed;
  }

  private tick(): void {
    const r = this.regs;
    for (const reg of [0x00, 0x01]) {
      const value = fromBcd(r[reg]);
      if (value < 59) {
        r[reg] = toBcd(value + 1);
        return;
      }
      r[reg] = 0x00;
    }
    if (!this.nextHour()) return;
    r[DS1307_REG_DAY] = (r[DS1307_REG_DAY] % 7) + 1;
    const date = fromBcd(r[0x04]);
    const month = fromBcd(r[0x05]);
    const year = fromBcd(r[0x06]);
    const last = ds1307DaysInMonth(year, month);
    if (date > last) {
      throw new Error(
        `ds1307: cannot count on from date ${date} of month ${month}, year ${String(year).padStart(2, '0')}; ` +
          'the datasheet leaves an illogical date undefined',
      );
    }
    if (date < last) {
      r[0x04] = toBcd(date + 1);
      return;
    }
    r[0x04] = 0x01;
    if (month < 12) {
      r[0x05] = toBcd(month + 1);
      return;
    }
    r[0x05] = 0x01;
    r[0x06] = toBcd((year + 1) % 100);
  }

  /** Advance the hours register one hour; true when the day rolls over. */
  private nextHour(): boolean {
    const h = this.regs[DS1307_REG_HOURS];
    if (h & DS1307_HOUR_12) {
      const hour = fromBcd(h & 0x1f);
      const pm = h & DS1307_PM;
      if (hour === 11) {
        this.regs[DS1307_REG_HOURS] = DS1307_HOUR_12 | (pm ^ DS1307_PM) | toBcd(12);
        return pm !== 0;
      }
      this.regs[DS1307_REG_HOURS] = DS1307_HOUR_12 | pm | toBcd(hour === 12 ? 1 : hour + 1);
      return false;
    }
    const hour = fromBcd(h);
    if (hour === 23) {
      this.regs[DS1307_REG_HOURS] = 0x00;
      return true;
    }
    this.regs[DS1307_REG_HOURS] = toBcd(hour + 1);
    return false;
  }

  /**
   * Pin the time registers to an epoch's (seconds) UTC wall-time fields, in
   * the current 12/24-hour mode, day of week Sunday = 1, CH unchanged; the
   * second restarts now. UTC keeps a test asserting the printed time
   * timezone-independent.
   */
  setEpoch(epochSeconds: number): void {
    const d = new Date(Math.floor(epochSeconds) * 1000);
    const hour = d.getUTCHours();
    const hours =
      this.regs[DS1307_REG_HOURS] & DS1307_HOUR_12
        ? DS1307_HOUR_12 | (hour >= 12 ? DS1307_PM : 0) | toBcd(hour % 12 || 12)
        : toBcd(hour);
    this.regs.set([
      (this.regs[DS1307_REG_SECONDS] & DS1307_CLOCK_HALT) | toBcd(d.getUTCSeconds()),
      toBcd(d.getUTCMinutes()),
      hours,
      d.getUTCDay() + 1,
      toBcd(d.getUTCDate()),
      toBcd(d.getUTCMonth() + 1),
      toBcd(d.getUTCFullYear() % 100),
    ]);
    this.secondOrigin = this.nowSeconds();
    this.secondsCounted = 0;
  }

  // ── Registers ───────────────────────────────────────────────────────────

  /** The register value a time register write stores; throws when its BCD field is out of range. */
  private checkTimeField(reg: number, value: number): number {
    let name: string;
    let bits: number;
    let lo: number;
    let hi: number;
    let stored: number;
    if (reg === DS1307_REG_HOURS) {
      [bits, lo, hi] = value & DS1307_HOUR_12 ? [0x1f, 1, 12] : [0x3f, 0, 23];
      name = 'hours';
      stored = value & 0x7f;
    } else {
      [name, bits, lo, hi] = DS1307_FIELDS[reg]!;
      stored = value & bits;
    }
    const field = value & bits;
    if ((field & 0x0f) > 9 || fromBcd(field) < lo || fromBcd(field) > hi) {
      throw new Error(
        `ds1307: ${name} register write 0x${hex2(value)} is not BCD ${lo}-${hi}; ` +
          'the datasheet leaves an illogical time undefined',
      );
    }
    return stored;
  }

  private writeRegister(reg: number, value: number): void {
    if (reg > DS1307_REG_CONTROL) {
      this.regs[reg] = value;
      return;
    }
    if (reg === DS1307_REG_CONTROL) {
      this.regs[reg] = value & DS1307_CONTROL_BITS;
      return;
    }
    const stored = this.checkTimeField(reg, value);
    const now = this.nowSeconds();
    this.sync(now);
    if (reg === DS1307_REG_SECONDS) {
      this.regs[reg] = value;
      // Writing seconds resets the divider chain.
      this.secondOrigin = now;
      this.secondsCounted = 0;
    } else {
      this.regs[reg] = stored;
    }
  }

  private readRegister(reg: number): number {
    if (reg >= DS1307_REG_CONTROL) return this.regs[reg];
    if (this.latched === null) {
      this.sync(this.nowSeconds());
      this.latched = this.regs.slice(0, DS1307_REG_CONTROL);
    }
    return this.latched[reg];
  }

  /** Snapshot of the 64-byte register file (the rest of the 256 read 0). */
  dumpRegisters(): Uint8Array {
    this.sync(this.nowSeconds());
    const buf = new Uint8Array(256);
    buf.set(this.regs);
    return buf;
  }

  start(): void {
    this.firstByte = true;
    this.latched = null;
  }

  writeByte(value: number): boolean {
    if (this.firstByte) {
      if (value >= DS1307_REG_COUNT) {
        throw new Error(`ds1307: register address 0x${hex2(value)} is past the last register 0x3f`);
      }
      this.regPointer = value;
      this.firstByte = false;
      return true;
    }
    this.writeRegister(this.regPointer, value);
    this.regPointer = (this.regPointer + 1) % DS1307_REG_COUNT;
    return true;
  }

  readByte(): number {
    const val = this.readRegister(this.regPointer);
    this.regPointer = (this.regPointer + 1) % DS1307_REG_COUNT;
    return val;
  }

  stop(): void {
    this.firstByte = true;
    this.latched = null;
  }
}

/**
 * Virtual temperature / humidity sensor (address 0x48).
 * Returns fixed temperature (configurable) and humidity.
 */
export class VirtualTempSensor implements I2CDevice {
  public address = 0x48;
  private regPointer = 0;
  private firstByte = true;

  /** Temperature in degrees C * 100 (e.g. 2350 = 23.50 C) */
  public temperature = 2350;
  /** Humidity in % * 100 */
  public humidity = 5500;

  writeByte(value: number): boolean {
    if (this.firstByte) {
      this.regPointer = value;
      this.firstByte = false;
    }
    return true;
  }

  readByte(): number {
    let val = 0;
    // Register 0: temp high byte, 1: temp low byte, 2: humidity high, 3: humidity low
    switch (this.regPointer) {
      case 0:
        val = (this.temperature >> 8) & 0xff;
        break;
      case 1:
        val = this.temperature & 0xff;
        break;
      case 2:
        val = (this.humidity >> 8) & 0xff;
        break;
      case 3:
        val = this.humidity & 0xff;
        break;
      default:
        val = 0xff;
    }
    this.regPointer = (this.regPointer + 1) & 0xff;
    return val;
  }

  stop(): void {
    this.firstByte = true;
  }
}

/**
 * Virtual BMP280 barometric pressure / temperature sensor.
 *
 * Supports I2C addresses 0x76 (SDO=0) or 0x77 (SDO=1).
 *
 * Register map (subset):
 *   0x88–0x9F  Calibration data (trimming parameters)
 *   0xD0       chip_id  = 0x58  (BMP280 production; BME280 = 0x60)
 *   0xF3       status   = 0x00 (measurement complete, no NVM copy)
 *   0xF4       ctrl_meas (mode, osrs_t, osrs_p) — writable
 *   0xF5       config    — writable
 *   0xF7–0xF9  press_msb / press_lsb / press_xlsb  (20-bit ADC)
 *   0xFA–0xFC  temp_msb  / temp_lsb  / temp_xlsb   (20-bit ADC)
 *
 * The calibration parameters are the BMP280 datasheet example values (Section 8.2).
 * They produce T ≈ 25°C, P ≈ 1006 hPa from the corresponding raw ADC values.
 *
 * Setting `temperature` (°C) and `pressure` (hPa) properties recomputes raw ADC
 * registers using a binary search over the Bosch compensation formulas so that
 * Arduino sketches using the Adafruit_BMP280 / Bosch driver get realistic values.
 */
export class VirtualBMP280 implements I2CDevice {
  public address: number;

  protected readonly registers = new Uint8Array(256);
  private regPtr = 0;
  private firstByte = true;

  // ── BMP280 datasheet Section 8.2 example calibration ───────────────────
  private readonly DIG_T1 = 27504;
  private readonly DIG_T2 = 26435;
  private readonly DIG_T3 = -1000;
  private readonly DIG_P1 = 36477;
  private readonly DIG_P2 = -10685;
  private readonly DIG_P3 = 3024;
  private readonly DIG_P4 = 2855;
  private readonly DIG_P5 = 140;
  private readonly DIG_P6 = -7;
  private readonly DIG_P7 = 15500;
  private readonly DIG_P8 = -14600;
  private readonly DIG_P9 = 6000;

  private _temperatureC = 25.0;
  private _pressureHPa = 1013.25;

  constructor(address = 0x76) {
    this.address = address;
    this.initCalibration();
    this.updateMeasurements();
  }

  // ── Public configurable properties ──────────────────────────────────────

  get temperatureC(): number {
    return this._temperatureC;
  }
  set temperatureC(v: number) {
    this._temperatureC = v;
    this.updateMeasurements();
  }

  get pressureHPa(): number {
    return this._pressureHPa;
  }
  set pressureHPa(v: number) {
    this._pressureHPa = v;
    this.updateMeasurements();
  }

  // ── I2CDevice interface ─────────────────────────────────────────────────

  writeByte(value: number): boolean {
    if (this.firstByte) {
      this.regPtr = value;
      this.firstByte = false;
    } else {
      // Writable registers (ctrl_meas, config) — store them
      this.registers[this.regPtr] = value;
      this.regPtr = (this.regPtr + 1) & 0xff;
    }
    return true;
  }

  readByte(): number {
    const val = this.registers[this.regPtr];
    this.regPtr = (this.regPtr + 1) & 0xff;
    return val;
  }

  stop(): void {
    this.firstByte = true;
  }

  /** Snapshot the full 256-byte register file (calibration + ADC results). */
  dumpRegisters(): Uint8Array {
    return new Uint8Array(this.registers);
  }

  // ── Compensation formulas (Bosch 32-bit integer + double precision) ────

  /** Compute t_fine from a 20-bit raw temperature ADC value. */
  protected tFine(adcT: number): number {
    const var1 = (((adcT >> 3) - (this.DIG_T1 << 1)) * this.DIG_T2) >> 11;
    const sub = (adcT >> 4) - this.DIG_T1;
    const var2 = (((sub * sub) >> 12) * this.DIG_T3) >> 14;
    return var1 + var2;
  }

  /** Compute temperature in 0.01 °C from a 20-bit raw ADC value. */
  private compensateT(adcT: number): number {
    return (this.tFine(adcT) * 5 + 128) >> 8;
  }

  /**
   * Compute pressure in Pa (double precision) from raw ADC values.
   * Uses the Bosch floating-point compensation formula.
   */
  private compensateP(adcP: number, adcT: number): number {
    const tf = this.tFine(adcT);
    let var1 = tf / 2.0 - 64000.0;
    let var2 = (var1 * var1 * this.DIG_P6) / 32768.0;
    var2 = var2 + var1 * this.DIG_P5 * 2.0;
    var2 = var2 / 4.0 + this.DIG_P4 * 65536.0;
    var1 = ((this.DIG_P3 * var1 * var1) / 524288.0 + this.DIG_P2 * var1) / 524288.0;
    var1 = (1.0 + var1 / 32768.0) * this.DIG_P1;
    if (var1 === 0) return 0;
    let p = 1048576.0 - adcP;
    p = ((p - var2 / 4096.0) * 6250.0) / var1;
    const v1b = (this.DIG_P9 * p * p) / 2147483648.0;
    const v2b = (p * this.DIG_P8) / 32768.0;
    return p + (v1b + v2b + this.DIG_P7) / 16.0;
  }

  /**
   * Binary-search for the 20-bit raw ADC value that produces the target
   * temperature (in 0.01 °C units after integer compensation).
   */
  protected findAdcT(targetCentidegrees: number): number {
    let lo = 0,
      hi = (1 << 20) - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.compensateT(mid) < targetCentidegrees) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * Binary-search for the 20-bit raw ADC value that produces the target
   * pressure (in Pa). Pressure is monotonically decreasing in adcP.
   */
  private findAdcP(targetPa: number, adcT: number): number {
    let lo = 0,
      hi = (1 << 20) - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.compensateP(mid, adcT) > targetPa) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Encode a 20-bit ADC value into three register bytes (msb, lsb, xlsb). */
  private static encodeAdc20(val: number): [number, number, number] {
    return [(val >> 12) & 0xff, (val >> 4) & 0xff, (val & 0xf) << 4];
  }

  // ── Register initialisation ─────────────────────────────────────────────

  private initCalibration(): void {
    const r = this.registers;
    const wu16 = (a: number, v: number) => {
      r[a] = v & 0xff;
      r[a + 1] = (v >> 8) & 0xff;
    };
    const ws16 = (a: number, v: number) => wu16(a, v & 0xffff);

    r[0xd0] = 0x58; // chip_id BMP280 (production silicon; BME280 uses 0x60)
    r[0xf3] = 0x00; // status  (measurement done)
    r[0xf4] = 0x00; // ctrl_meas default
    r[0xf5] = 0x00; // config default

    wu16(0x88, this.DIG_T1);
    ws16(0x8a, this.DIG_T2);
    ws16(0x8c, this.DIG_T3);
    wu16(0x8e, this.DIG_P1);
    ws16(0x90, this.DIG_P2);
    ws16(0x92, this.DIG_P3);
    ws16(0x94, this.DIG_P4);
    ws16(0x96, this.DIG_P5);
    ws16(0x98, this.DIG_P6);
    ws16(0x9a, this.DIG_P7);
    ws16(0x9c, this.DIG_P8);
    ws16(0x9e, this.DIG_P9);
  }

  /** Recompute raw ADC registers from current temperature / pressure. */
  protected updateMeasurements(): void {
    const targetT = Math.round(this._temperatureC * 100);
    const targetP = this._pressureHPa * 100; // hPa → Pa

    const adcT = this.findAdcT(targetT);
    const adcP = this.findAdcP(targetP, adcT);

    const [pMsb, pLsb, pXlsb] = VirtualBMP280.encodeAdc20(adcP);
    const [tMsb, tLsb, tXlsb] = VirtualBMP280.encodeAdc20(adcT);

    this.registers[0xf7] = pMsb;
    this.registers[0xf8] = pLsb;
    this.registers[0xf9] = pXlsb;
    this.registers[0xfa] = tMsb;
    this.registers[0xfb] = tLsb;
    this.registers[0xfc] = tXlsb;
  }
}

/**
 * Virtual DS3231 real-time clock with on-chip temperature sensor.
 *
 * Address: 0x68 (fixed — same package as DS1307, one or the other per bus).
 *
 * Register map (subset):
 *   0x00  Seconds  (BCD, 0–59)
 *   0x01  Minutes  (BCD, 0–59)
 *   0x02  Hours    (BCD, 0–23, 24-hour mode)
 *   0x03  Day      (BCD, 1–7, 1=Sunday)
 *   0x04  Date     (BCD, 1–31)
 *   0x05  Month    (BCD, 1–12)
 *   0x06  Year     (BCD, 0–99)
 *   0x0E  Control  (writable)
 *   0x0F  Status   = 0x00 (OSF cleared, no alarms)
 *   0x11  Temp MSB = integer degrees C (signed)
 *   0x12  Temp LSB = fractional in bits 7:6 (0.25°C steps)
 *
 * Time is taken from the host browser clock.
 * Temperature defaults to 25°C and is configurable via `temperatureC`.
 */
export class VirtualDS3231 implements I2CDevice {
  public readonly address = 0x68;

  public temperatureC = 25.0;

  private regPtr = 0;
  private firstByte = true;

  private toBCD(n: number): number {
    return ((Math.floor(n / 10) & 0xf) << 4) | ((n % 10) & 0xf);
  }

  private readRegister(reg: number): number {
    const now = new Date();
    switch (reg) {
      case 0x00:
        return this.toBCD(now.getSeconds());
      case 0x01:
        return this.toBCD(now.getMinutes());
      case 0x02:
        return this.toBCD(now.getHours());
      case 0x03:
        return this.toBCD(now.getDay() + 1); // 1=Sunday
      case 0x04:
        return this.toBCD(now.getDate());
      case 0x05:
        return this.toBCD(now.getMonth() + 1);
      case 0x06:
        return this.toBCD(now.getFullYear() % 100);
      case 0x0e:
        return 0x00; // Control: oscillator enabled, no alarm outputs
      case 0x0f:
        return 0x00; // Status:  OSF=0 (no oscillator stop), alarms cleared
      case 0x11: {
        // Temperature MSB: signed integer degrees C
        const intTemp = Math.trunc(this.temperatureC);
        return intTemp & 0xff;
      }
      case 0x12: {
        // Temperature LSB: fractional in bits 7:6, 0.25°C resolution
        const frac = this.temperatureC - Math.trunc(this.temperatureC);
        const q = Math.round(frac / 0.25) & 0x03;
        return (q << 6) & 0xff;
      }
      default:
        return 0x00;
    }
  }

  writeByte(value: number): boolean {
    if (this.firstByte) {
      this.regPtr = value;
      this.firstByte = false;
    } else {
      // Accept writes to control registers (0x0E, 0x0F, alarm registers, etc.)
      // We simply ignore the written value since this is a read-only time source.
      this.regPtr = (this.regPtr + 1) & 0x1f;
    }
    return true;
  }

  readByte(): number {
    const val = this.readRegister(this.regPtr);
    this.regPtr = (this.regPtr + 1) & 0x1f;
    return val;
  }

  stop(): void {
    this.firstByte = true;
  }

  /** Snapshot the current register state (time + temperature). */
  dumpRegisters(): Uint8Array {
    const buf = new Uint8Array(256);
    for (let r = 0; r < 0x20; r++) buf[r] = this.readRegister(r);
    return buf;
  }
}

/**
 * Virtual PCF8574 8-bit I/O expander.
 *
 * The PCF8574 exposes a single 8-bit quasi-bidirectional I/O port over I2C.
 *  - Writing one byte sets the output latch (pins driven LOW for 0, HIGH/HiZ for 1).
 *  - Reading one byte returns the current pin state (output latch AND-ed with external input).
 *
 * This is the most common I2C interface for 4-bit LCD backpacks.
 *
 * Configurable address: 0x20–0x27 (PCF8574) or 0x38–0x3F (PCF8574A).
 * Default: 0x27 (all address pins HIGH, typical for LCD backpacks).
 *
 * `portState` holds the current 8-bit port value read back by the Arduino.
 * Sketch writes update `outputLatch`; reads return `portState & outputLatch` (open-drain).
 */
export class VirtualPCF8574 implements I2CDevice {
  public address: number;

  /** Current state of the 8 I/O pins as seen from the outside (external input). */
  public portState = 0xff;

  /** Output latch: bits the Arduino last wrote.  1 = released (input/Hi-Z), 0 = driven LOW. */
  public outputLatch = 0xff;

  /** Optional callback when the Arduino writes to the port (e.g. to update an LCD visual). */
  public onWrite: ((value: number) => void) | null = null;

  constructor(address = 0x27) {
    this.address = address;
  }

  writeByte(value: number): boolean {
    this.outputLatch = value;
    if (this.onWrite) this.onWrite(value);
    return true;
  }

  readByte(): number {
    // Open-drain: pin reads HIGH only when both outputLatch and portState are HIGH
    return this.portState & this.outputLatch & 0xff;
  }

  stop(): void {
    // PCF8574 is stateless (no register pointer) — explicit no-op for interface clarity
  }
}
