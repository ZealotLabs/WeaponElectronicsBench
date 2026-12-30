/**
 * avr-line-change.test.ts — AVRSimulator.onLineChange on a timer's external
 * clock pin. avr8js rewrites that pin's externalClockListeners slot whenever
 * the timer's clock select changes; on the Uno, T0 is D4 and T1 is D5, and the
 * Arduino core's init() configures both timers before setup() runs.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';

vi.stubGlobal('requestAnimationFrame', (_cb: FrameRequestCallback) => 1);
vi.stubGlobal('cancelAnimationFrame', vi.fn());

const EMPTY_HEX = ':00000001FF\n';

// ATmega328P Timer0: TCNT0 0x46, TCCR0B 0x45 (CS02:0 = 3 → clk/64, 7 → T0 rising edge).
const TCNT0 = 0x46;
const TCCR0B = 0x45;

type Cpu = { writeData(addr: number, value: number): void; readData(addr: number): number; tick(): void; cycles: number };

function cpuOf(sim: AVRSimulator): Cpu {
  return (sim as unknown as { cpu: Cpu }).cpu;
}

function setClockSelect(cpu: Cpu, cs: number): void {
  cpu.writeData(TCCR0B, cs);
  // The timer applies a new divider on its next clock event, one cycle out.
  cpu.cycles++;
  cpu.tick();
}

describe('onLineChange on the Uno T0 pin (D4)', () => {
  let sim: AVRSimulator;
  let cpu: Cpu;

  beforeEach(() => {
    sim = new AVRSimulator(new PinManager(), 'uno');
    sim.loadHex(EMPTY_HEX);
    cpu = cpuOf(sim);
  });
  afterEach(() => sim.stop());

  it('keeps reporting line changes after Timer0 changes its clock select', () => {
    const levels: boolean[] = [];
    sim.onLineChange(4, (high) => levels.push(high));
    setClockSelect(cpu, 3);
    sim.setPinState(4, true);
    sim.setPinState(4, false);
    expect(levels).toEqual([true, false]);
  });

  it('still clocks Timer0 from T0 alongside the subscriber', () => {
    const levels: boolean[] = [];
    sim.onLineChange(4, (high) => levels.push(high));
    setClockSelect(cpu, 7);
    const before = cpu.readData(TCNT0);
    sim.setPinState(4, true);
    sim.setPinState(4, false);
    sim.setPinState(4, true);
    expect(cpu.readData(TCNT0)).toBe(before + 2);
    expect(levels).toEqual([true, false, true]);
  });

  it('stops calling a subscriber after it unsubscribes', () => {
    const levels: boolean[] = [];
    const unsubscribe = sim.onLineChange(4, (high) => levels.push(high));
    sim.setPinState(4, true);
    unsubscribe!();
    sim.setPinState(4, false);
    expect(levels).toEqual([true]);
  });
});
