/**
 * HD44780 character-LCD controller behind its parallel bus, per the Hitachi
 * HD44780U datasheet. The `lcd1602` / `lcd2002` / `lcd2004` parts feed it one
 * call per E falling edge with RS, the DB7–DB0 bus byte and the edge's
 * simulated time. R/W is tied low: the controller is written, never read.
 *
 * Timing uses the typical execution times (fOSC = 270 kHz). A write that
 * starts while the controller is busy is lost, as on a module whose MCU cannot
 * poll the busy flag:
 *   - until 15 ms after the supply rises ("wait for more than 15 ms after VCC
 *     rises to 4.5 V"; every circuit powers the module from 5 V);
 *   - 1.52 ms after Clear Display and Return Home, 37 µs after anything else;
 *   - 4.1 ms and 100 µs after the first and second Function Set following
 *     power-on — the waits initialization by instruction requires before the
 *     busy flag can be relied on.
 * In 4-bit mode a write spans two E edges; it is lost when its first edge
 * falls while busy, and its second nibble is still consumed, so the nibble
 * pairing never slips.
 *
 * Power-on state is the internal-reset state: DDRAM filled with spaces, 8-bit
 * interface, 1-line display, display off, address increment, no shift.
 */

const POWER_ON_NS = 15_000_000;
const EXECUTION_NS = 37_000;
const CLEAR_OR_HOME_NS = 1_520_000;
const INIT_FUNCTION_SET_NS = [4_100_000, 100_000];

interface RowLayout {
  /** DDRAM line the row shows: 0 → 0x00–, 1 → 0x40–. */
  line: 0 | 1;
  /** Position within that line of the row's first cell. */
  start: number;
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

/** CGRAM rows put the leftmost dot in bit 4; the wokwi font puts it in bit 0. */
const mirror5 = (b: number) =>
  ((b & 0x01) << 4) | ((b & 0x02) << 2) | (b & 0x04) | ((b & 0x08) >> 2) | ((b & 0x10) >> 4);

export class Hd44780Parallel {
  readonly cols: number;
  private readonly ddram = new Uint8Array(0x80).fill(0x20);
  private readonly cgram = new Uint8Array(64);
  private readonly rows: RowLayout[];

  private ac = 0;
  private acInCgram = false;
  private increment = true;
  private shiftOnWrite = false;
  private displayOn = false;
  private cursorOn = false;
  private blinkOn = false;
  private eightBit = true;
  private twoLine = false;
  private displayShift = 0;
  private functionSets = 0;
  private readyAtNs: number;

  // 4-bit mode: the first nibble of the write in progress.
  private highNibble: number | null = null;
  private highNibbleNs: number | null = null;
  private highNibbleLost = false;

  /** Bumped on every CGRAM write, so the host knows when to re-render glyphs. */
  cgramVersion = 0;
  /** Receives a description of every write lost to the busy/power-on rule. */
  onLost: ((message: string) => void) | null = null;

  /** `vccRiseNs` is when the supply rose on the board clock that `latch` times use. */
  constructor(cols: number, rowCount: number, vccRiseNs: number) {
    this.cols = cols;
    if (rowCount === 2) {
      this.rows = [
        { line: 0, start: 0 },
        { line: 1, start: 0 },
      ];
    } else if (rowCount === 4) {
      this.rows = [
        { line: 0, start: 0 },
        { line: 1, start: 0 },
        { line: 0, start: cols },
        { line: 1, start: cols },
      ];
    } else {
      throw new Error(`HD44780: ${rowCount}-row modules are not modeled`);
    }
    this.readyAtNs = vccRiseNs + POWER_ON_NS;
  }

  get cursorEnabled(): boolean {
    return this.cursorOn;
  }

  get blinkEnabled(): boolean {
    return this.blinkOn;
  }

  /**
   * One E falling edge. `bus` carries DB7–DB0 (DB3–DB0 are ignored in 4-bit
   * mode). `tNs` is the edge's simulated time, or null on a board without a
   * simulated clock, where timing is not checked.
   */
  latch(rs: boolean, bus: number, tNs: number | null): void {
    const busy = tNs !== null && tNs < this.readyAtNs;
    if (this.eightBit) {
      if (busy) this.reportLost(rs, bus, tNs);
      else this.execute(rs, bus, tNs);
      return;
    }
    const nibble = (bus >> 4) & 0x0f;
    if (this.highNibble === null) {
      this.highNibble = nibble;
      this.highNibbleNs = tNs;
      this.highNibbleLost = busy;
      return;
    }
    const byte = (this.highNibble << 4) | nibble;
    this.highNibble = null;
    if (this.highNibbleLost) this.reportLost(rs, byte, this.highNibbleNs);
    else this.execute(rs, byte, tNs);
  }

  /** The cells as shown: all spaces while the display is off. */
  visibleCharacters(): Uint8Array {
    const out = new Uint8Array(this.cols * this.rows.length).fill(0x20);
    if (!this.displayOn) return out;
    const lineLength = this.twoLine ? 40 : 80;
    this.rows.forEach(({ line, start }, r) => {
      // 1-line mode drives only the first line's rows.
      if (line === 1 && !this.twoLine) return;
      for (let c = 0; c < this.cols; c++) {
        const pos = mod(start + c + this.displayShift, lineLength);
        out[r * this.cols + c] = this.ddram[line * 0x40 + pos];
      }
    });
    return out;
  }

  /** Cell under the address counter, or null when it is not on screen. */
  cursorCell(): { x: number; y: number } | null {
    if (!this.displayOn || this.acInCgram) return null;
    const line = this.twoLine && this.ac >= 0x40 ? 1 : 0;
    const lineLength = this.twoLine ? 40 : 80;
    for (let r = 0; r < this.rows.length; r++) {
      const row = this.rows[r];
      if (row.line !== line) continue;
      const x = mod(this.ac - line * 0x40 - row.start - this.displayShift, lineLength);
      if (x < this.cols) return { x, y: r };
    }
    return null;
  }

  /** `rom` with codes 0x00–0x0F replaced by the CGRAM glyphs (0x08–0x0F alias 0x00–0x07). */
  glyphFont(rom: Uint8Array): Uint8Array {
    const font = Uint8Array.from(rom);
    for (let code = 0; code < 16; code++) {
      for (let row = 0; row < 8; row++) {
        font[code * 8 + row] = mirror5(this.cgram[(code & 7) * 8 + row]);
      }
    }
    return font;
  }

  private reportLost(rs: boolean, byte: number, tNs: number | null): void {
    const ms = (ns: number) => (ns / 1e6).toFixed(3);
    this.onLost?.(
      `${rs ? 'data' : 'instruction'} 0x${byte.toString(16).padStart(2, '0')} at ` +
        `${ms(tNs as number)} ms lost: controller busy until ${ms(this.readyAtNs)} ms`,
    );
  }

  private execute(rs: boolean, byte: number, tNs: number | null): void {
    const busyNs = rs ? this.writeData(byte) : this.instruction(byte);
    if (tNs !== null) this.readyAtNs = tNs + busyNs;
  }

  private writeData(byte: number): number {
    if (this.acInCgram) {
      this.cgram[this.ac] = byte;
      this.cgramVersion++;
    } else {
      this.ddram[this.ac] = byte;
      // Entry-mode shift moves the display with the cursor on DDRAM writes only.
      if (this.shiftOnWrite) this.displayShift += this.increment ? 1 : -1;
    }
    this.moveAddress(this.increment);
    return EXECUTION_NS;
  }

  private instruction(byte: number): number {
    if (byte & 0x80) {
      this.setDdramAddress(byte & 0x7f);
      return EXECUTION_NS;
    }
    if (byte & 0x40) {
      this.ac = byte & 0x3f;
      this.acInCgram = true;
      return EXECUTION_NS;
    }
    if (byte & 0x20) return this.functionSet(byte);
    if (byte & 0x10) {
      const right = (byte & 0x04) !== 0;
      if (byte & 0x08) this.displayShift += right ? -1 : 1;
      else this.moveAddress(right);
      return EXECUTION_NS;
    }
    if (byte & 0x08) {
      this.displayOn = (byte & 0x04) !== 0;
      this.cursorOn = (byte & 0x02) !== 0;
      this.blinkOn = (byte & 0x01) !== 0;
      return EXECUTION_NS;
    }
    if (byte & 0x04) {
      this.increment = (byte & 0x02) !== 0;
      this.shiftOnWrite = (byte & 0x01) !== 0;
      return EXECUTION_NS;
    }
    if (byte & 0x02) {
      this.ac = 0;
      this.acInCgram = false;
      this.displayShift = 0;
      return CLEAR_OR_HOME_NS;
    }
    if (byte & 0x01) {
      this.ddram.fill(0x20);
      this.ac = 0;
      this.acInCgram = false;
      this.displayShift = 0;
      this.increment = true;
      return CLEAR_OR_HOME_NS;
    }
    throw new Error('HD44780: instruction 0x00 is not defined');
  }

  private functionSet(byte: number): number {
    this.eightBit = (byte & 0x10) !== 0;
    this.twoLine = (byte & 0x08) !== 0;
    if (!this.twoLine && byte & 0x04) {
      throw new Error('HD44780: the 5×10-dot font (Function Set N=0, F=1) is not modeled');
    }
    const busyNs = INIT_FUNCTION_SET_NS[this.functionSets] ?? EXECUTION_NS;
    this.functionSets++;
    return busyNs;
  }

  private setDdramAddress(address: number): void {
    const exists = this.twoLine
      ? address <= 0x27 || (address >= 0x40 && address <= 0x67)
      : address <= 0x4f;
    if (!exists) {
      throw new Error(
        `HD44780: DDRAM address 0x${address.toString(16)} does not exist in ` +
          `${this.twoLine ? 2 : 1}-line mode`,
      );
    }
    this.ac = address;
    this.acInCgram = false;
  }

  /** Step the address counter, wrapping DDRAM lines as the datasheet's address map does. */
  private moveAddress(forward: boolean): void {
    if (this.acInCgram) {
      this.ac = mod(this.ac + (forward ? 1 : -1), 64);
      return;
    }
    if (this.twoLine) {
      if (forward) this.ac = this.ac === 0x27 ? 0x40 : this.ac >= 0x67 ? 0x00 : this.ac + 1;
      else this.ac = this.ac === 0x40 ? 0x27 : this.ac === 0x00 ? 0x67 : this.ac - 1;
    } else {
      if (forward) this.ac = this.ac >= 0x4f ? 0x00 : this.ac + 1;
      else this.ac = this.ac === 0x00 ? 0x4f : this.ac - 1;
    }
  }
}
