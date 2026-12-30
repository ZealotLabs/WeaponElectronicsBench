/**
 * ATmega2560 ADC reference/MUX/vector decoding, and ADIF write-one-to-clear
 * on the AVR boards. Conversions go through the real register hooks: write
 * ADMUX / ADCSRB, start with ADSC, advance the CPU clock until ADSC clears,
 * read ADCL/ADCH. Expected codes are floor(V / Vref * 1024), as avr8js
 * computes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { FirmwareRejected } from '../simulation/FirmwareRejected';

let rafQueue: FrameRequestCallback[] = [];
beforeEach(() => {
  rafQueue = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

const EMPTY_HEX = ':00000001FF\n';

// Same data-space addresses on the 328P and the 2560.
const ADCL = 0x78;
const ADCH = 0x79;
const ADCSRA = 0x7a;
const ADCSRB = 0x7b;
const ADMUX = 0x7c;
const ADEN = 0x80;
const ADSC = 0x40;
const ADIF = 0x10;
const ADIE = 0x08;
const MUX5 = 0x08;
const SREG = 0x5f;

// LDI r16,0x50; STS ADMUX,r16 (REFS0 | MUX 0x10 = ADC0-ADC1 differential);
// LDI r16,0xC7; STS ADCSRA,r16 (ADEN | ADSC | /128); RJMP .-2
const MEGA_DIFF_CONVERSION_HEX = ':0E00000000E500937C0007EC00937A00FFCF30\n' + ':00000001FF\n';

function makeSim(variant: 'uno' | 'mega') {
  const sim = new AVRSimulator(new PinManager(), variant);
  sim.loadHex(EMPTY_HEX);
  const adc = sim.getADC()!;
  const cpu = (sim as unknown as {
    cpu: { data: Uint8Array; cycles: number; pc: number; writeData(a: number, v: number): void; tick(): void };
  }).cpu;
  return { sim, adc, cpu };
}

type Sim = ReturnType<typeof makeSim>;

function runUntilAdscClears({ adc, cpu }: Sim): void {
  for (let i = 0; i < 1000 && cpu.data[ADCSRA] & ADSC; i++) {
    cpu.cycles += adc.sampleCycles;
    cpu.tick();
  }
  expect(cpu.data[ADCSRA] & ADSC).toBe(0);
}

function convert(m: Sim, admux: number, adcsrb = 0): number {
  m.cpu.writeData(ADCSRB, adcsrb);
  m.cpu.writeData(ADMUX, admux);
  m.cpu.writeData(ADCSRA, ADEN | ADSC | 0x07);
  runUntilAdscClears(m);
  return m.cpu.data[ADCL] | (m.cpu.data[ADCH] << 8);
}

const refs = (r: number) => r << 6;

describe('ATmega2560 ADC', () => {
  it('converts against REFS 00/01/10/11 = AREF / AVCC / 1.1 V / 2.56 V', () => {
    const m = makeSim('mega');
    m.adc.channelValues[0] = 0.5;
    expect(convert(m, refs(0))).toBe(102); // avr8js AREF = 5 V
    expect(convert(m, refs(1))).toBe(102);
    expect(convert(m, refs(2))).toBe(465);
    expect(convert(m, refs(3))).toBe(200);
    m.sim.stop();
  });

  it('reads ADC0-7 without MUX5 and ADC8-15 with MUX5', () => {
    const m = makeSim('mega');
    for (let ch = 0; ch < 16; ch++) m.adc.channelValues[ch] = 0.25 * (ch + 1);
    for (let ch = 0; ch < 8; ch++) {
      expect(convert(m, refs(1) | ch)).toBe(Math.floor(((0.25 * (ch + 1)) / 5) * 1024));
      expect(convert(m, refs(1) | ch, MUX5)).toBe(Math.floor(((0.25 * (ch + 9)) / 5) * 1024));
    }
    m.sim.stop();
  });

  it('reads the 1.1 V bandgap at MUX 0x1E and GND at 0x1F', () => {
    const m = makeSim('mega');
    expect(convert(m, refs(1) | 0x1e)).toBe(225);
    m.adc.channelValues[15] = 3;
    expect(convert(m, refs(1) | 0x1f)).toBe(0);
    m.sim.stop();
  });

  it('rejects differential/gain and reserved MUX codes when a conversion starts', () => {
    const m = makeSim('mega');
    const start = (admux: number, adcsrb = 0) => {
      m.cpu.writeData(ADCSRB, adcsrb);
      m.cpu.writeData(ADMUX, admux);
      m.cpu.writeData(ADCSRA, ADEN | ADSC | 0x07);
    };
    // MUX 8 is the 328P's temperature sensor but ADC0-ADC0 10x on the 2560.
    for (const [admux, adcsrb] of [[0x08, 0], [0x10, 0], [0x1d, 0], [0x08, MUX5], [0x1e, MUX5]]) {
      let err: unknown;
      try {
        start(refs(1) | admux, adcsrb);
      } catch (e) {
        err = e;
      }
      expect((err as Error).constructor).toBe(Error); // plain Error = firmware rejection
      expect((err as Error).message).toMatch(/^ATmega2560 ADC: MUX5:0 = 0x[0-9a-f]+ is not supported$/);
    }
    // Selecting a code without starting a conversion is allowed.
    m.cpu.writeData(ADCSRA, 0);
    m.cpu.writeData(ADMUX, refs(1) | 0x10);
    expect(() => m.cpu.writeData(ADCSRA, ADEN)).not.toThrow();
    m.sim.stop();
  });

  it('stops a running Mega with FirmwareRejected on a differential conversion', async () => {
    const sim = new AVRSimulator(new PinManager(), 'mega');
    sim.loadHex(MEGA_DIFF_CONVERSION_HEX);
    sim.start();
    const p = sim.runToCycle(10_000);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    rafQueue.splice(0).forEach((cb) => cb(50));
    err.mockRestore();
    await expect(p).rejects.toBeInstanceOf(FirmwareRejected);
    await expect(p).rejects.toThrow('ATmega2560 ADC: MUX5:0 = 0x10 is not supported');
  });

  it.each([
    ['mega', 0x3a],
    ['uno', 0x2a],
  ] as const)('%s raises ADC_vect at its own vector', (variant, vector) => {
    const m = makeSim(variant);
    m.cpu.data[SREG] = 0x80; // I flag
    m.cpu.writeData(ADMUX, refs(1));
    m.cpu.writeData(ADCSRA, ADEN | ADSC | ADIE | 0x07);
    for (let i = 0; i < 1000 && m.cpu.pc === 0; i++) {
      m.cpu.cycles += m.adc.sampleCycles;
      m.cpu.tick();
    }
    expect(m.cpu.pc).toBe(vector);
    m.sim.stop();
  });
});

describe('ADCSRA ADIF', () => {
  it.each(['uno', 'mega'] as const)('%s clears ADIF on writing one and keeps it on writing zero', (variant) => {
    const m = makeSim(variant);
    convert(m, refs(1));
    expect(m.cpu.data[ADCSRA] & ADIF).toBe(ADIF);
    m.cpu.writeData(ADCSRA, ADEN | 0x07);
    expect(m.cpu.data[ADCSRA] & ADIF).toBe(ADIF);
    m.cpu.writeData(ADCSRA, m.cpu.data[ADCSRA] | ADIF); // ADCSRA |= _BV(ADIF)
    expect(m.cpu.data[ADCSRA] & ADIF).toBe(0);
    m.sim.stop();
  });

  it('drops the pending ADC interrupt when ADIF is cleared', () => {
    const m = makeSim('uno');
    m.cpu.writeData(ADMUX, refs(1));
    m.cpu.writeData(ADCSRA, ADEN | ADSC | ADIE | 0x07);
    runUntilAdscClears(m); // I flag clear: the interrupt stays pending
    m.cpu.writeData(ADCSRA, m.cpu.data[ADCSRA] | ADIF);
    m.cpu.data[SREG] = 0x80;
    m.cpu.tick();
    expect(m.cpu.pc).toBe(0);
    m.sim.stop();
  });
});
