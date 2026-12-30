/**
 * ds1307-protocol.test.ts — protocol-level tests for VirtualDS1307, the twin
 * of parts/embedgym_parts/i2c/ds1307.py (parts/test/py/test_ds1307.py
 * runs the same cases): power-on contents, clock halt, the counter with its
 * 12/24-hour, day-of-week and calendar carries, per-byte writes, the read
 * latch, control register, RAM, pointer wrap and the raises for illogical
 * writes.
 */

import { describe, it, expect } from 'vitest';
import { I2CBusManager, VirtualDS1307, nullI2CMaster } from '../simulation/I2CBusManager';

const bcd = (n: number) => (Math.floor(n / 10) << 4) | n % 10;
const fromBcd = (b: number) => (b >> 4) * 10 + (b & 0x0f);
const hours12 = (hour: number, pm: boolean) => 0x40 | (pm ? 0x20 : 0) | bcd(hour);

function makeRtc() {
  const clock = { seconds: 0 };
  const dev = new VirtualDS1307(() => clock.seconds);
  return { dev, clock };
}

/** A fresh part whose sketch cleared CH at virtual 0, leaving the time 00:00:00. */
function makeRunningRtc() {
  const rtc = makeRtc();
  writeRegs(rtc.dev, 0x00, 0x00);
  return rtc;
}

/** One write transaction: pointer, data bytes, STOP. */
function writeRegs(dev: VirtualDS1307, reg: number, ...data: number[]): void {
  dev.writeByte(reg);
  for (const b of data) dev.writeByte(b);
  dev.stop();
}

/** Pointer write, repeated START, `count` reads, STOP. */
function readRegs(dev: VirtualDS1307, reg: number, count: number): number[] {
  dev.writeByte(reg);
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(dev.readByte());
  dev.stop();
  return out;
}

/** The 8-byte adjust() write of seconds..year in BCD. */
function writeTime(dev: VirtualDS1307, ...fields: number[]): void {
  writeRegs(dev, 0x00, ...fields.map(bcd));
}

function readTime(dev: VirtualDS1307): number[] {
  return readRegs(dev, 0x00, 7).map(fromBcd);
}

describe('VirtualDS1307 — power-on and clock halt', () => {
  it('powers on halted at the datasheet contents', () => {
    const { dev, clock } = makeRtc();
    expect(dev.address).toBe(0x68);
    expect(readRegs(dev, 0x00, 8)).toEqual([0x80, 0x00, 0x00, 0x01, 0x01, 0x01, 0x00, 0x03]);
    expect(readRegs(dev, 0x08, 56)).toEqual(new Array(56).fill(0));
    clock.seconds = 61.5;
    expect(readRegs(dev, 0x00, 3)).toEqual([0x80, 0x00, 0x00]);
  });

  it('clearing CH starts the second at the write', () => {
    const { dev, clock } = makeRtc();
    clock.seconds = 10.3;
    writeRegs(dev, 0x00, bcd(5));
    clock.seconds = 11.299;
    expect(readTime(dev)[0]).toBe(5);
    clock.seconds = 11.3;
    expect(readTime(dev)[0]).toBe(6);
    clock.seconds = 70.3;
    expect(readTime(dev).slice(0, 2)).toEqual([5, 1]);
  });

  it('setting CH halts and holds the time', () => {
    const { dev, clock } = makeRunningRtc();
    clock.seconds = 12.5;
    writeRegs(dev, 0x00, 0x80 | bcd(30));
    clock.seconds = 100;
    expect(readRegs(dev, 0x00, 2)).toEqual([0x80 | bcd(30), 0x00]);
    writeRegs(dev, 0x00, bcd(30));
    clock.seconds = 101;
    expect(readTime(dev).slice(0, 2)).toEqual([31, 0]);
  });
});

describe('VirtualDS1307 — counting', () => {
  it('a burst read latches the time at its first byte', () => {
    const { dev, clock } = makeRunningRtc();
    clock.seconds = 59.9;
    dev.writeByte(0x00);
    const first = dev.readByte();
    clock.seconds = 60.1; // the second rolls over mid-burst
    const minutes = dev.readByte();
    dev.stop();
    expect([first, minutes]).toEqual([bcd(59), bcd(0)]);
    expect(readTime(dev).slice(0, 2)).toEqual([0, 1]);
  });

  it('a repeated START on the bus re-latches the time', () => {
    const { dev, clock } = makeRunningRtc();
    const bus = new I2CBusManager(nullI2CMaster());
    bus.addDevice(dev);
    const reads: number[] = [];
    const master = { ...nullI2CMaster(), completeRead: (v: number) => reads.push(v) };
    bus.attachMaster(master);
    clock.seconds = 59.9;
    bus.connectToSlave(0x68, true);
    bus.writeByte(0x00);
    bus.connectToSlave(0x68, false);
    bus.readByte(true); // seconds 59
    clock.seconds = 61.2;
    bus.connectToSlave(0x68, false); // repeated START, no STOP
    bus.readByte(true); // minutes, from a fresh latch
    bus.stop();
    expect(reads).toEqual([bcd(59), bcd(1)]);
  });

  it('each written byte lands and the clock ticks from the seconds write', () => {
    const { dev, clock } = makeRtc();
    clock.seconds = 0.5;
    writeTime(dev, 0, 37, 15, 2, 2, 2, 26);
    expect(readTime(dev)).toEqual([0, 37, 15, 2, 2, 2, 26]);
    clock.seconds = 1.499;
    expect(readTime(dev)[0]).toBe(0);
    clock.seconds = 1.5;
    expect(readTime(dev)[0]).toBe(1);
    clock.seconds = 60.5;
    expect(readTime(dev).slice(0, 3)).toEqual([0, 38, 15]);
  });

  it('only a seconds write restarts the second', () => {
    const { dev, clock } = makeRunningRtc();
    clock.seconds = 0.6;
    writeRegs(dev, 0x01, bcd(10));
    clock.seconds = 1.0;
    expect(readTime(dev).slice(0, 2)).toEqual([1, 10]);
    clock.seconds = 1.6;
    writeRegs(dev, 0x00, bcd(30));
    clock.seconds = 2.599;
    expect(readTime(dev)[0]).toBe(30);
    clock.seconds = 2.6;
    expect(readTime(dev)[0]).toBe(31);
  });

  it('the day of week is a user counter that increments at midnight', () => {
    const { dev, clock } = makeRtc();
    writeTime(dev, 59, 59, 23, 5, 2, 2, 26);
    expect(readTime(dev)[3]).toBe(5);
    clock.seconds = 1;
    expect(readTime(dev).slice(2, 5)).toEqual([0, 6, 3]);
    writeTime(dev, 59, 59, 23, 7, 3, 2, 26);
    clock.seconds = 2;
    expect(readTime(dev)[3]).toBe(1);
    writeTime(dev, 59, 59, 23, 0, 4, 2, 26); // RTClib's adjust() writes day 0
    clock.seconds = 3;
    expect(readTime(dev)[3]).toBe(1);
  });

  it('12-hour mode counts through noon and midnight', () => {
    const { dev, clock } = makeRtc();
    writeRegs(dev, 0x00, bcd(59), bcd(59), hours12(11, false), 0x03, bcd(9), bcd(4), bcd(26));
    clock.seconds = 1;
    expect(readRegs(dev, 0x02, 1)).toEqual([hours12(12, true)]);
    writeRegs(dev, 0x00, bcd(59), bcd(59), hours12(12, true));
    clock.seconds = 2;
    expect(readRegs(dev, 0x02, 1)).toEqual([hours12(1, true)]);
    writeRegs(dev, 0x00, bcd(59), bcd(59), hours12(11, true));
    clock.seconds = 3;
    expect(readRegs(dev, 0x02, 3)).toEqual([hours12(12, false), 0x04, bcd(10)]);
    writeRegs(dev, 0x00, bcd(59), bcd(59), hours12(12, false));
    clock.seconds = 4;
    expect(readRegs(dev, 0x02, 3)).toEqual([hours12(1, false), 0x04, bcd(10)]);
  });

  it('rolls over into a leap day and a new year', () => {
    const { dev, clock } = makeRtc();
    writeTime(dev, 59, 59, 23, 6, 28, 2, 28);
    clock.seconds = 1;
    expect(readTime(dev)).toEqual([0, 0, 0, 7, 29, 2, 28]);
    writeTime(dev, 59, 59, 23, 6, 28, 2, 27);
    clock.seconds = 2;
    expect(readTime(dev).slice(4)).toEqual([1, 3, 27]);
    writeTime(dev, 59, 59, 23, 7, 31, 12, 99);
    clock.seconds = 3;
    expect(readTime(dev)).toEqual([0, 0, 0, 1, 1, 1, 0]);
  });

  it('a partial write keeps the other fields; a pointer-only write changes nothing', () => {
    const { dev } = makeRtc();
    writeRegs(dev, 0x02);
    expect(readRegs(dev, 0x00, 7)).toEqual([0x80, 0x00, 0x00, 0x01, 0x01, 0x01, 0x00]);
    writeTime(dev, 30, 37, 15, 2, 2, 2, 26);
    writeRegs(dev, 0x02, bcd(7));
    expect(readTime(dev)).toEqual([30, 37, 7, 2, 2, 2, 26]);
  });
});

describe('VirtualDS1307 — raises', () => {
  it.each([
    [0x00, 0x5a],
    [0x00, 0x60],
    [0x01, 0x60],
    [0x02, 0x24],
    [0x02, 0x1a],
    [0x02, 0x40],
    [0x02, 0x53],
    [0x04, 0x00],
    [0x04, 0x32],
    [0x05, 0x00],
    [0x05, 0x13],
    [0x06, 0xa0],
    [0x06, 0x0a],
  ])('an illogical write to 0x%s of 0x%s throws', (reg, value) => {
    const { dev } = makeRtc();
    expect(() => writeRegs(dev, reg, value)).toThrow('is not BCD');
  });

  it('counting on from a date past its month throws', () => {
    const { dev, clock } = makeRtc();
    writeTime(dev, 59, 59, 23, 1, 29, 2, 27); // 29 February of a common year
    clock.seconds = 0.5;
    expect(readTime(dev)[4]).toBe(29);
    clock.seconds = 1;
    expect(() => readTime(dev)).toThrow('ds1307: cannot count on from date 29 of month 2');
  });

  it('a register address past 0x3F throws', () => {
    const { dev } = makeRtc();
    expect(() => dev.writeByte(0x40)).toThrow('ds1307: register address 0x40 is past the last register');
  });
});

describe('VirtualDS1307 — epoch, control, RAM, pointer', () => {
  it('setEpoch sets the UTC fields, Sunday = 1, and restarts the second now', () => {
    const { dev, clock } = makeRunningRtc();
    clock.seconds = 1.7;
    dev.setEpoch(1907742600); // 2030-06-15 08:30:00 UTC, a Saturday
    expect(readTime(dev)).toEqual([0, 30, 8, 7, 15, 6, 30]);
    clock.seconds = 2.6999;
    expect(readTime(dev)[0]).toBe(0);
    clock.seconds = 2.7001;
    expect(readTime(dev)[0]).toBe(1);
    dev.setEpoch(0);
    expect(readRegs(dev, 0x00, 7)).toEqual([0x00, 0x00, 0x00, 0x05, 0x01, 0x01, 0x70]);
  });

  it('setEpoch mid-burst shows at the next START', () => {
    const { dev } = makeRunningRtc();
    dev.start();
    dev.writeByte(0x00);
    dev.start();
    expect(dev.readByte()).toBe(0x00);
    dev.setEpoch(1907742600); // 08:30:00
    expect(dev.readByte()).toBe(0x00); // minutes from the transaction's latch
    dev.stop();
    expect(readTime(dev).slice(0, 3)).toEqual([0, 30, 8]);
  });

  it('setEpoch keeps CH and the 12-hour mode', () => {
    const { dev, clock } = makeRtc();
    dev.setEpoch(1907742600 + 6 * 3600); // 14:30:00 UTC
    expect(readRegs(dev, 0x00, 3)).toEqual([0x80, bcd(30), bcd(14)]);
    clock.seconds = 5;
    expect(readRegs(dev, 0x00, 1)).toEqual([0x80]);
    writeRegs(dev, 0x02, hours12(1, false));
    dev.setEpoch(1907742600 + 6 * 3600);
    expect(readRegs(dev, 0x02, 1)).toEqual([hours12(2, true)]);
  });

  it('the pointer runs from the clock into control and wraps from 0x3F to seconds', () => {
    const { dev } = makeRtc();
    expect(readRegs(dev, 0x05, 3)).toEqual([bcd(1), bcd(0), 0x03]);
    expect(readRegs(dev, 0x3f, 2)).toEqual([0x00, 0x80]);
  });

  it('RAM holds what is written and a write wraps into the clock', () => {
    const { dev } = makeRtc();
    const data = Array.from({ length: 56 }, (_, i) => 0x10 + i);
    writeRegs(dev, 0x08, ...data);
    expect(readRegs(dev, 0x08, 56)).toEqual(data);
    writeRegs(dev, 0x3f, 0xab, bcd(12)); // 0x3F, then seconds: CH cleared
    expect(readRegs(dev, 0x3f, 2)).toEqual([0xab, bcd(12)]);
  });

  it('the control register stores OUT, SQWE and RS', () => {
    const { dev } = makeRtc();
    writeRegs(dev, 0x07, 0xff);
    expect(readRegs(dev, 0x07, 1)).toEqual([0x93]);
    writeRegs(dev, 0x07, 0x10); // SQWE at 1 Hz, as Zephyr's driver writes it
    expect(readRegs(dev, 0x07, 1)).toEqual([0x10]);
  });

  it('dumpRegisters snapshots the 64-byte file', () => {
    const { dev } = makeRtc();
    writeRegs(dev, 0x08, 0x5a);
    const dump = dev.dumpRegisters();
    expect(dump.length).toBe(256);
    expect(Array.from(dump.slice(0, 9))).toEqual([0x80, 0x00, 0x00, 0x01, 0x01, 0x01, 0x00, 0x03, 0x5a]);
  });
});
