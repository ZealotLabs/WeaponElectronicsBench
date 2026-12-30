/**
 * reset() must rebuild the Mega's peripherals with ATmega2560 interrupt
 * vectors, like loadHex() does. The fixture prints a 20-character string at
 * 9600 baud: the first byte goes straight to UDR0, the rest drain through the
 * USART0_UDRE interrupt, so a wrong vector restarts the sketch instead.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';

vi.stubGlobal('requestAnimationFrame', () => 1);
vi.stubGlobal('cancelAnimationFrame', vi.fn());

const HEX = readFileSync(join(__dirname, 'fixtures/mega-serial-tx/mega-serial-tx.ino.hex'), 'utf8');
const RUN_CYCLES = 16_000 * 50;

function runAndCollect(sim: AVRSimulator): string {
  let out = '';
  sim.onSerialData = (ch) => {
    out += ch;
  };
  for (let i = 0; i < RUN_CYCLES; i++) sim.step();
  return out;
}

describe('Mega reset() interrupt vectors', () => {
  it('interrupt-driven Serial TX prints the same output after reset()', () => {
    const sim = new AVRSimulator(new PinManager(), 'mega');
    sim.loadHex(HEX);
    expect(runAndCollect(sim)).toBe('0123456789ABCDEFGHIJ');

    sim.reset();
    expect(runAndCollect(sim)).toBe('0123456789ABCDEFGHIJ');
  });
});
