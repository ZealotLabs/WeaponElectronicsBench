/**
 * HD44780 parallel-bus controller (Hd44780Parallel): datasheet timing, the
 * power-on state, CGRAM, display shift and the DDRAM address map. The bus is
 * driven the way firmware drives it — one `latch` per E falling edge, stamped
 * with simulated time.
 */
import { describe, it, expect } from 'vitest';
import { Hd44780Parallel } from '../simulation/displays/Hd44780Parallel';

const US = 1_000;
const MS = 1_000_000;

function bus(cols = 16, rows = 2, vccRiseNs = 0) {
  const lcd = new Hd44780Parallel(cols, rows, vccRiseNs);
  const lost: string[] = [];
  lcd.onLost = (m) => lost.push(m);
  let t = 50 * MS;
  const wait = (ns: number) => {
    t += ns;
  };
  // One 4-bit nibble on DB7–DB4, then the 100 µs LiquidCrystal leaves after each.
  const nibble = (rs: boolean, n: number) => {
    lcd.latch(rs, n << 4, t);
    wait(100 * US);
  };
  const send = (rs: boolean, byte: number) => {
    nibble(rs, byte >> 4);
    nibble(rs, byte & 0x0f);
  };
  const cmd = (byte: number) => send(false, byte);
  const print = (s: string) => {
    for (const ch of s) send(true, ch.charCodeAt(0));
  };
  /** Datasheet Figure 24 (4-bit), leaving the display off. */
  const init = (functionSet = 0x28) => {
    nibble(false, 0x3);
    wait(4500 * US);
    nibble(false, 0x3);
    wait(4500 * US);
    nibble(false, 0x3);
    wait(150 * US);
    nibble(false, 0x2);
    cmd(functionSet);
    cmd(0x08);
    cmd(0x01);
    wait(2 * MS);
    cmd(0x06);
  };
  const row = (r: number) =>
    String.fromCharCode(...lcd.visibleCharacters().slice(r * cols, (r + 1) * cols));
  return {
    lcd,
    lost,
    wait,
    nibble,
    cmd,
    print,
    init,
    row,
    now: () => t,
    setNow: (ns: number) => {
      t = ns;
    },
  };
}

const pad = (s: string, cols = 16) => s.padEnd(cols, ' ');

describe('HD44780 — power-on and initialization', () => {
  it('shows nothing and ignores every write until 15 ms after the supply rises', () => {
    const b = bus();
    b.setNow(14_900 * US);
    b.nibble(false, 0x3);
    expect(b.lost).toHaveLength(1);
    expect(b.lost[0]).toContain('busy until 15.000 ms');
    b.setNow(15 * MS);
    b.init();
    b.cmd(0x0c);
    b.print('ok');
    expect(b.row(0)).toBe(pad('ok'));
    expect(b.lost).toHaveLength(1);
  });

  it('measures the power-on window from the supply rise, not from the clock origin', () => {
    const b = bus(16, 2, -65 * MS);
    b.setNow(0);
    b.init();
    b.cmd(0x0c);
    b.print('x');
    expect(b.row(0)).toBe(pad('x'));
    expect(b.lost).toEqual([]);
  });

  it('holds the first Function Set 4.1 ms and the second 100 µs', () => {
    const b = bus();
    b.nibble(false, 0x3); // Function Set #1 at 50 ms
    b.setNow(54_099 * US);
    b.nibble(false, 0x3);
    expect(b.lost).toHaveLength(1);
    b.setNow(54_100 * US);
    b.nibble(false, 0x3); // #2
    b.setNow(54_199 * US);
    b.nibble(false, 0x3);
    expect(b.lost).toHaveLength(2);
    b.setNow(54_200 * US);
    b.nibble(false, 0x3); // #3: the usual 37 µs from here on
    b.setNow(54_237 * US);
    b.nibble(false, 0x2);
    expect(b.lost).toHaveLength(2);
    b.cmd(0x28);
    b.cmd(0x0c);
    b.print('A');
    expect(b.row(0)).toBe(pad('A'));
  });

  it('never executes a firmware init that skips the 4.1 ms wait', () => {
    const b = bus();
    for (const n of [0x3, 0x3, 0x3, 0x2]) b.nibble(false, n);
    expect(b.lost).toHaveLength(3);
  });

  it('powers up with the display off and in 1-line mode', () => {
    const b = bus();
    const byte = (rs: boolean, v: number) => {
      b.lcd.latch(rs, v, b.now());
      b.wait(100 * US);
    };
    byte(true, 0x41);
    expect(b.row(0)).toBe(pad(''));
    byte(false, 0x0c);
    expect(b.row(0)).toBe(pad('A'));
    expect(() => byte(false, 0xd0)).toThrow(/0x50 does not exist in 1-line mode/);
  });

  it('hides text written while the display is off', () => {
    const b = bus();
    b.init();
    b.print('HIDDEN');
    expect(b.row(0)).toBe(pad(''));
    b.cmd(0x0c);
    expect(b.row(0)).toBe(pad('HIDDEN'));
  });

  it('shows only the first line in 1-line mode, 80 cells long', () => {
    const b = bus();
    b.init(0x20);
    b.cmd(0x0c);
    b.cmd(0x80 | 0x4f);
    b.print('ZA');
    expect(b.row(0)).toBe(pad('A'));
    expect(b.row(1)).toBe(pad(''));
    b.cmd(0x0e);
    b.cmd(0x80 | 0x40);
    for (let i = 0; i < 0x40; i++) b.cmd(0x18);
    expect(b.lcd.cursorCell()).toEqual({ x: 0, y: 0 });
  });

  it('re-synchronises when the init sequence runs again in 4-bit mode', () => {
    const b = bus();
    b.init();
    b.init();
    b.cmd(0x0c);
    b.print('Hi');
    expect(b.row(0)).toBe(pad('Hi'));
  });

  it('accepts a full 8-bit bus', () => {
    const b = bus();
    const byte = (rs: boolean, v: number) => {
      b.lcd.latch(rs, v, b.now());
      b.wait(100 * US);
    };
    byte(false, 0x38);
    b.wait(4100 * US);
    byte(false, 0x38);
    byte(false, 0x38);
    byte(false, 0x0c);
    byte(true, 0x41);
    expect(b.row(0)).toBe(pad('A'));
  });

  it('rejects the 5×10 font and the undefined instruction 0x00', () => {
    const b = bus();
    b.init();
    expect(() => b.cmd(0x00)).toThrow(/0x00 is not defined/);
    expect(() => b.cmd(0x24)).toThrow(/5×10-dot font/);
  });
});

describe('HD44780 — busy time', () => {
  it('loses a write right after Clear Display and accepts one after 1.52 ms', () => {
    const b = bus();
    b.init();
    b.cmd(0x0c);
    b.print('old');
    b.cmd(0x01);
    b.print('X');
    b.wait(1520 * US);
    b.print('Y');
    expect(b.row(0)).toBe(pad('Y'));
    expect(b.lost).toEqual([expect.stringContaining('data 0x58')]);
  });

  it('holds Return Home 1.52 ms', () => {
    const b = bus();
    b.init();
    b.cmd(0x0c);
    b.print('ab');
    b.cmd(0x02);
    b.print('X');
    expect(b.lost).toHaveLength(1);
    b.wait(1520 * US);
    b.print('Y');
    expect(b.row(0)).toBe(pad('Yb'));
  });

  it('holds every other write 37 µs, and a lost 4-bit write keeps nibble pairing', () => {
    const b = bus();
    b.init();
    b.cmd(0x0c);
    const write = (byte: number, highNs: number, lowNs: number) => {
      b.lcd.latch(true, byte & 0xf0, highNs);
      b.lcd.latch(true, (byte & 0x0f) << 4, lowNs);
    };
    const t0 = b.now();
    write(0x41, t0, t0 + 1 * US); // busy until t0 + 38 µs
    write(0x42, t0 + 37 * US, t0 + 38 * US);
    write(0x43, t0 + 38 * US, t0 + 39 * US);
    expect(b.row(0)).toBe(pad('AC'));
    expect(b.lost).toEqual([expect.stringContaining('data 0x42')]);
  });

  it('checks no timing on a board without a simulated clock', () => {
    const lcd = new Hd44780Parallel(16, 2, 0);
    const send = (rs: boolean, v: number) => {
      lcd.latch(rs, v & 0xf0, null);
      lcd.latch(rs, (v & 0x0f) << 4, null);
    };
    for (const n of [0x3, 0x3, 0x3, 0x2]) lcd.latch(false, n << 4, null);
    [0x28, 0x0c, 0x01].forEach((c) => send(false, c));
    send(true, 0x41);
    expect(String.fromCharCode(lcd.visibleCharacters()[0])).toBe('A');
  });
});

describe('HD44780 — RAM, address map and shift', () => {
  it('Clear Display resets the entry mode to increment', () => {
    const b = bus();
    b.init();
    b.cmd(0x0c);
    b.cmd(0x04); // decrement
    b.cmd(0x01);
    b.wait(2 * MS);
    b.print('AB');
    expect(b.row(0)).toBe(pad('AB'));
  });

  it('writes CGRAM after Set CGRAM Address without touching DDRAM', () => {
    const b = bus();
    b.init();
    b.cmd(0x0c);
    b.print('Y');
    b.cmd(0x48); // character 1, row 0
    b.print(String.fromCharCode(0x10, 0x01, 0x1f, 0, 0, 0, 0, 0));
    expect(b.row(0)).toBe(pad('Y'));
    b.cmd(0x81);
    b.print('\x01\x09Z');
    expect(b.row(0)).toBe(pad('Y\x01\x09Z'));
    const font = b.lcd.glyphFont(new Uint8Array(2048).fill(0xaa));
    // Leftmost dot is bit 4 in CGRAM and bit 0 in the wokwi font; 0x09 aliases 0x01.
    for (const code of [1, 9]) {
      expect(Array.from(font.slice(code * 8, code * 8 + 3))).toEqual([0x01, 0x10, 0x1f]);
    }
    expect(font[0x41 * 8]).toBe(0xaa);
  });

  it('wraps the address counter from 0x27 to 0x40 and 0x67 to 0x00 in 2-line mode', () => {
    const b = bus();
    b.init();
    b.cmd(0x0c);
    b.cmd(0x80 | 0x27);
    b.print('ab');
    b.cmd(0x80 | 0x67);
    b.print('cd');
    expect(b.row(0)).toBe(pad('d'));
    expect(b.row(1)).toBe(pad('b'));
    expect(() => b.cmd(0x80 | 0x28)).toThrow(/0x28 does not exist in 2-line mode/);
  });

  it('shifts the display both ways and Return Home undoes it', () => {
    const b = bus();
    b.init();
    b.cmd(0x0c);
    b.print('AB');
    b.cmd(0x18);
    expect(b.row(0)).toBe(pad('B'));
    b.cmd(0x1c);
    b.cmd(0x1c);
    expect(b.row(0)).toBe(pad(' AB'));
    b.cmd(0x02);
    b.wait(2 * MS);
    expect(b.row(0)).toBe(pad('AB'));
  });

  it('moves the cursor without writing on a cursor shift', () => {
    const b = bus();
    b.init();
    b.cmd(0x0e);
    b.print('AB');
    b.cmd(0x10);
    expect(b.lcd.cursorCell()).toEqual({ x: 1, y: 0 });
    b.print('C');
    expect(b.row(0)).toBe(pad('AC'));
  });

  it('shifts the display on DDRAM writes in entry mode S=1', () => {
    const b = bus();
    b.init();
    b.cmd(0x0c);
    b.cmd(0x80 | 0x10);
    b.cmd(0x07);
    b.print('ABC');
    expect(b.row(0)).toBe(pad('             ABC'));
    // The cursor rides along one cell past the text, off screen.
    expect(b.lcd.cursorCell()).toBeNull();
    b.cmd(0x48);
    b.print('\x00');
    expect(b.row(0)).toBe(pad('             ABC'));
  });

  it('lays a 20×4 module out as two 40-cell lines', () => {
    const b = bus(20, 4);
    b.init();
    b.cmd(0x0c);
    for (const [addr, s] of [[0x00, 'r0'], [0x40, 'r1'], [0x14, 'r2'], [0x54, 'r3']] as const) {
      b.cmd(0x80 | addr);
      b.print(s);
    }
    expect([0, 1, 2, 3].map((r) => b.row(r).trimEnd())).toEqual(['r0', 'r1', 'r2', 'r3']);
    b.cmd(0x18);
    expect(b.row(0)).toBe('0'.padEnd(19) + 'r');
  });
});
