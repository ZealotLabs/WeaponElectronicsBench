/**
 * avr-pin-mode-events.test.ts
 *
 * Covers AVRSimulator's pin-direction API — `getPinMode` / `onPinModeChange` —
 * which parts modelling a passive network (the membrane keypad) need in order
 * to tell "driving HIGH" from "input with pull-up".
 *
 * The load-bearing property is that DDR-only writes reach the new subscribers
 * while the legacy PORT-diff consumers (PinManager, the oscilloscope hook) see
 * exactly the call sequence they saw before this API existed. Parking an
 * output at high impedance — `pinMode(pin, INPUT)` after a strobe — touches
 * only DDR, which is why the old model could not represent it.
 *
 * Registers are driven through `cpu.writeData`, which runs avr8js's write
 * hooks exactly as an OUT instruction would.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import type { PinMode } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';

vi.stubGlobal('requestAnimationFrame', (_cb: FrameRequestCallback) => 1);
vi.stubGlobal('cancelAnimationFrame', vi.fn());

const EMPTY_HEX = ':00000001FF\n';

// ATmega328P PORTD block: PIND 0x29, DDRD 0x2A, PORTD 0x2B.
const DDRD = 0x2a;
const PORTD = 0x2b;
// ATmega2560 PORTA block: DDRA 0x21, PORTA 0x22. PA0 → Arduino Mega pin 22.
const DDRA = 0x21;
const PORTA = 0x22;

function cpuOf(sim: AVRSimulator) {
  return (sim as unknown as { cpu: { writeData(addr: number, value: number): void } }).cpu;
}

describe('getPinMode', () => {
  let pm: PinManager;
  let sim: AVRSimulator;

  beforeEach(() => {
    pm = new PinManager();
    sim = new AVRSimulator(pm);
  });
  afterEach(() => sim.stop());

  it('reports input before loadHex — the AVR GPIO reset state', () => {
    expect(sim.getPinMode(3)).toBe('input');
  });

  it('reads the live DDR+PORT composite', () => {
    sim.loadHex(EMPTY_HEX);
    const cpu = cpuOf(sim);
    expect(sim.getPinMode(3)).toBe('input');

    cpu.writeData(PORTD, 1 << 3); // PORT bit set while still an input = pull-up
    expect(sim.getPinMode(3)).toBe('input-pullup');

    cpu.writeData(DDRD, 1 << 3); // now an output, PORT bit still set
    expect(sim.getPinMode(3)).toBe('output-high');

    cpu.writeData(PORTD, 0);
    expect(sim.getPinMode(3)).toBe('output-low');

    cpu.writeData(DDRD, 0); // parked at high impedance
    expect(sim.getPinMode(3)).toBe('input');
  });

  it('reports input for a pin this board does not expose', () => {
    sim.loadHex(EMPTY_HEX);
    expect(sim.getPinMode(42)).toBe('input');
  });
});

describe('onPinModeChange — DDR-only writes', () => {
  let pm: PinManager;
  let sim: AVRSimulator;

  beforeEach(() => {
    pm = new PinManager();
    sim = new AVRSimulator(pm);
    sim.loadHex(EMPTY_HEX);
  });
  afterEach(() => sim.stop());

  it('fires on a DDR-only write while PinManager sees nothing', () => {
    const modes: PinMode[] = [];
    sim.onPinModeChange(3, (m) => modes.push(m));
    const pinChange = vi.fn();
    pm.onPinChange(3, pinChange);

    const cpu = cpuOf(sim);
    cpu.writeData(DDRD, 1 << 3); // output-low; PORT register never touched

    expect(modes).toEqual(['output-low']);
    expect(pinChange).not.toHaveBeenCalled();
    expect(pm.getOutputPins().has(3)).toBe(false);
    expect(pm.getPinPull(3)).toBe(0);
  });

  it('follows a full strobe-and-park sequence', () => {
    const modes: PinMode[] = [];
    sim.onPinModeChange(3, (m) => modes.push(m));
    const pinChange = vi.fn();
    pm.onPinChange(3, pinChange);

    const cpu = cpuOf(sim);
    cpu.writeData(DDRD, 1 << 3); // drive LOW
    cpu.writeData(PORTD, 1 << 3); // drive HIGH
    cpu.writeData(DDRD, 0); // park: input, PORT bit still set → pull-up
    cpu.writeData(PORTD, 0); // release the pull-up

    expect(modes).toEqual(['output-low', 'output-high', 'input-pullup', 'input']);
    // Only the two PORT-register writes are visible to the legacy consumers.
    expect(pinChange.mock.calls).toEqual([
      [3, true],
      [3, false],
    ]);
  });

  it('does not fire when neither DDR nor PORT actually changes', () => {
    const modes: PinMode[] = [];
    sim.onPinModeChange(3, (m) => modes.push(m));
    const cpu = cpuOf(sim);
    cpu.writeData(DDRD, 1 << 3);
    cpu.writeData(DDRD, 1 << 3);
    expect(modes).toEqual(['output-low']);
  });

  it('only notifies the pin whose mode changed', () => {
    const pin3: PinMode[] = [];
    const pin4: PinMode[] = [];
    sim.onPinModeChange(3, (m) => pin3.push(m));
    sim.onPinModeChange(4, (m) => pin4.push(m));

    cpuOf(sim).writeData(DDRD, 1 << 3);

    expect(pin3).toEqual(['output-low']);
    expect(pin4).toEqual([]);
  });

  it('unsubscribes cleanly', () => {
    const modes: PinMode[] = [];
    const off = sim.onPinModeChange(3, (m) => modes.push(m))!;
    const cpu = cpuOf(sim);
    cpu.writeData(DDRD, 1 << 3);
    off();
    cpu.writeData(DDRD, 0);
    expect(modes).toEqual(['output-low']);
  });

  it('returns null for a pin with no GPIO port', () => {
    expect(sim.onPinModeChange(42, () => {})).toBeNull();
  });

  it('keeps subscriptions across reset(), which rebuilds the ports', () => {
    const modes: PinMode[] = [];
    sim.onPinModeChange(3, (m) => modes.push(m));
    sim.reset();

    cpuOf(sim).writeData(DDRD, 1 << 3);
    expect(modes).toEqual(['output-low']);
  });

  it('reports the correct mode to a listener that subscribes mid-scan', () => {
    const cpu = cpuOf(sim);
    cpu.writeData(DDRD, 1 << 3); // happens before anyone is listening

    const modes: PinMode[] = [];
    sim.onPinModeChange(3, (m) => modes.push(m));
    cpu.writeData(PORTD, 1 << 3);

    // No replay of the missed transition, but the next one is not swallowed as
    // a duplicate — the mode cache tracked it while unobserved.
    expect(modes).toEqual(['output-high']);
  });
});

describe('onPinModeChange — Mega', () => {
  let pm: PinManager;
  let sim: AVRSimulator;

  beforeEach(() => {
    pm = new PinManager();
    sim = new AVRSimulator(pm, 'mega');
    sim.loadHex(EMPTY_HEX);
  });
  afterEach(() => sim.stop());

  it('maps PORTA bit 0 to pin 22 and fires on DDR-only writes', () => {
    const modes: PinMode[] = [];
    sim.onPinModeChange(22, (m) => modes.push(m));
    const pinChange = vi.fn();
    pm.onPinChange(22, pinChange);

    const cpu = cpuOf(sim);
    cpu.writeData(DDRA, 0x21); // PA0 + PA5 as outputs → pins 22 and 27
    cpu.writeData(PORTA, 0x01); // PA0 HIGH
    cpu.writeData(DDRA, 0x20); // park PA0 at high impedance, PORT bit still set

    expect(modes).toEqual(['output-low', 'output-high', 'input-pullup']);
    expect(pinChange.mock.calls).toEqual([[22, true]]);
    expect(sim.getPinMode(27)).toBe('output-low');
  });
});
