/**
 * interactive-parts.test.ts
 *
 * Tests simulation logic for the six new components:
 *   neopixel, pir-motion-sensor, ks2e-m-dc5, hc-sr04, membrane-keypad, rotary-dialer
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';

// Side-effect imports — register all parts
import '../simulation/parts/BasicParts';
import '../simulation/parts/ComplexParts';
import '../simulation/parts/ChipParts';
import '../simulation/parts/SensorParts';

// ─── Globals ──────────────────────────────────────────────────────────────────
beforeEach(() => {
  let requestAnimationFrameCounter = 0;
  vi.stubGlobal(
    'requestAnimationFrame',
    (_cb: FrameRequestCallback) => ++requestAnimationFrameCounter,
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('setTimeout', vi.fn().mockReturnValue(1));
  vi.stubGlobal('clearTimeout', vi.fn());
  vi.stubGlobal('setInterval', vi.fn().mockReturnValue(42));
  vi.stubGlobal('clearInterval', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

// ─── Mock factories ───────────────────────────────────────────────────────────

function makeElement(props: Record<string, unknown> = {}): HTMLElement {
  return {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    ...props,
  } as unknown as HTMLElement;
}

function makeSimulator() {
  const pinManager = {
    onPinChange: vi.fn().mockReturnValue(() => {}),
    onPwmChange: vi.fn().mockReturnValue(() => {}),
    onHardReset: vi.fn().mockReturnValue(() => {}),
    triggerPinChange: vi.fn(),
  };
  return {
    pinManager,
    getADC: vi.fn().mockReturnValue(null),
    setPinState: vi.fn(),
    schedulePinChange: vi.fn(),
    getCurrentCycles: vi.fn().mockReturnValue(0),
    getClockHz: vi.fn().mockReturnValue(16_000_000),
    cpu: { data: new Uint8Array(512).fill(0), cycles: 0 },
  };
}

const pinMap =
  (map: Record<string, number>) =>
  (name: string): number | null =>
    name in map ? map[name] : null;

const noPins = (_name: string): number | null => null;

// ─── Registration ─────────────────────────────────────────────────────────────

describe('Interactive parts — registration', () => {
  const NEW_IDS = [
    'neopixel',
    'pir-motion-sensor',
    'ks2e-m-dc5',
    'hc-sr04',
    'membrane-keypad',
    'rotary-dialer',
  ];

  it('registers all six new component types', () => {
    for (const id of NEW_IDS) {
      expect(PartSimulationRegistry.get(id), `missing: ${id}`).toBeDefined();
    }
  });
});

// ─── neopixel ─────────────────────────────────────────────────────────────────

describe('neopixel — attachEvents', () => {
  it('registers onPinChange listener for DIN pin', () => {
    const logic = PartSimulationRegistry.get('neopixel');
    const el = makeElement();
    const sim = makeSimulator();
    const cleanup = logic!.attachEvents!(el, sim as any, pinMap({ DIN: 4 }));
    expect(sim.pinManager.onPinChange).toHaveBeenCalledWith(4, expect.any(Function));
    cleanup();
  });

  it('returns no-op cleanup when DIN pin is not connected', () => {
    const logic = PartSimulationRegistry.get('neopixel');
    const el = makeElement();
    const sim = makeSimulator();
    const cleanup = logic!.attachEvents!(el, sim as any, noPins);
    expect(sim.pinManager.onPinChange).not.toHaveBeenCalled();
    expect(() => cleanup()).not.toThrow();
  });
});

// ─── pir-motion-sensor ────────────────────────────────────────────────────────

describe('pir-motion-sensor — attachEvents', () => {
  it('sets OUT LOW on init and registers click listener', () => {
    const logic = PartSimulationRegistry.get('pir-motion-sensor');
    const el = makeElement();
    const sim = makeSimulator();
    logic!.attachEvents!(el, sim as any, pinMap({ OUT: 7 }));

    expect(sim.setPinState).toHaveBeenCalledWith(7, false); // idle LOW
    expect(el.addEventListener).toHaveBeenCalledWith('click', expect.any(Function));
  });

  it('drives OUT HIGH on click and schedules the cycle-clocked LOW', () => {
    const logic = PartSimulationRegistry.get('pir-motion-sensor');
    const el = makeElement();
    const sim = makeSimulator();
    logic!.attachEvents!(el, sim as any, pinMap({ OUT: 7 }));

    // Extract the click handler
    const clickCb = (el.addEventListener as ReturnType<typeof vi.fn>).mock.calls.find(
      ([event]: [string]) => event === 'click',
    )![1] as () => void;
    clickCb();

    expect(sim.setPinState).toHaveBeenCalledWith(7, true); // HIGH on click
    // 3 s hold on the CPU cycle clock (16 MHz), not wall-clock setTimeout
    expect(sim.schedulePinChange).toHaveBeenCalledWith(7, false, 3 * 16_000_000);
  });

  it('cleans up the click listener on cleanup', () => {
    const logic = PartSimulationRegistry.get('pir-motion-sensor');
    const el = makeElement();
    const sim = makeSimulator();
    const cleanup = logic!.attachEvents!(el, sim as any, pinMap({ OUT: 7 }));

    cleanup();
    expect(el.removeEventListener).toHaveBeenCalledWith('click', expect.any(Function));
  });

  it('returns no-op when OUT pin is not connected', () => {
    const logic = PartSimulationRegistry.get('pir-motion-sensor');
    const el = makeElement();
    const sim = makeSimulator();
    const cleanup = logic!.attachEvents!(el, sim as any, noPins);
    expect(sim.setPinState).not.toHaveBeenCalled();
    expect(() => cleanup()).not.toThrow();
  });
});

// ─── ks2e-m-dc5 (relay) ───────────────────────────────────────────────────────

describe('ks2e-m-dc5 — onPinStateChange', () => {
  it('has onPinStateChange handler but no attachEvents', () => {
    const logic = PartSimulationRegistry.get('ks2e-m-dc5');
    expect(logic).toBeDefined();
    expect(logic!.onPinStateChange).toBeTypeOf('function');
    expect(logic!.attachEvents).toBeUndefined();
  });

  it('does not throw when COIL1 goes HIGH', () => {
    const logic = PartSimulationRegistry.get('ks2e-m-dc5');
    const el = makeElement();
    expect(() => logic!.onPinStateChange!('COIL1', true, el)).not.toThrow();
  });

  it('does not throw when COIL2 goes LOW', () => {
    const logic = PartSimulationRegistry.get('ks2e-m-dc5');
    const el = makeElement();
    expect(() => logic!.onPinStateChange!('COIL2', false, el)).not.toThrow();
  });
});

// ─── hc-sr04 ──────────────────────────────────────────────────────────────────

describe('hc-sr04 — attachEvents', () => {
  it('sets ECHO LOW on init and watches TRIG pin', () => {
    const logic = PartSimulationRegistry.get('hc-sr04');
    const el = makeElement();
    const sim = makeSimulator();
    logic!.attachEvents!(el, sim as any, pinMap({ TRIG: 2, ECHO: 3 }));

    expect(sim.setPinState).toHaveBeenCalledWith(3, false); // ECHO initially LOW
    expect(sim.pinManager.onPinChange).toHaveBeenCalledWith(2, expect.any(Function));
  });

  // TRIG callback plus a clock the test advances: the part reads
  // getCurrentCycles() inside the callback, as on the AVR.
  function attachSonar(distance?: number) {
    const logic = PartSimulationRegistry.get('hc-sr04');
    const el = makeElement(distance === undefined ? {} : { distance });
    const sim = makeSimulator();
    let cycles = 0;
    sim.getCurrentCycles.mockImplementation(() => cycles);
    logic!.attachEvents!(el, sim as any, pinMap({ TRIG: 2, ECHO: 3 }), 'US1');
    const trigCb = sim.pinManager.onPinChange.mock.calls.find(([pin]) => pin === 2)![1] as (
      _: number,
      state: boolean,
    ) => void;
    const trig = (high: boolean, atCycle: number) => {
      cycles = atCycle;
      trigCb(2, high);
    };
    return { sim, trig };
  }

  it('starts a measurement on the falling edge of a >= 10 µs TRIG pulse', () => {
    const { sim, trig } = attachSonar(100);
    trig(true, 1_000);
    expect(sim.schedulePinChange).not.toHaveBeenCalled();
    trig(false, 1_160); // 10 µs at 16 MHz
    const rise = 1_160 + 9_600; // 600 µs
    const width = Math.round((100 / 17150) * 16_000_000);
    expect(sim.schedulePinChange.mock.calls).toEqual([
      [3, true, rise],
      [3, false, rise + width],
    ]);
  });

  it('ignores a TRIG pulse shorter than 9 µs and one ending mid-echo', () => {
    const { sim, trig } = attachSonar();
    trig(true, 0);
    trig(false, 143);
    expect(sim.schedulePinChange).not.toHaveBeenCalled();
    trig(true, 1_000);
    trig(false, 2_000);
    expect(sim.schedulePinChange).toHaveBeenCalledTimes(2);
    trig(true, 3_000);
    trig(false, 4_000); // echo still running
    expect(sim.schedulePinChange).toHaveBeenCalledTimes(2);
  });

  it('forgets a pending pulse and echo when the MCU restarts', () => {
    const { sim, trig } = attachSonar();
    trig(true, 1_000);
    trig(false, 2_000);
    expect(sim.schedulePinChange).toHaveBeenCalledTimes(2);
    const onReset = sim.pinManager.onHardReset.mock.calls[0][0] as () => void;
    onReset();
    trig(true, 0); // the restarted clock, inside the old echo's window
    trig(false, 1_000);
    expect(sim.schedulePinChange).toHaveBeenCalledTimes(4);
  });

  it('rejects a distance outside 2..400 cm', () => {
    expect(() => attachSonar(401)).toThrow(/outside 2\.\.400/);
  });

  it('returns no-op when TRIG or ECHO is not connected', () => {
    const logic = PartSimulationRegistry.get('hc-sr04');
    const el = makeElement();
    const sim = makeSimulator();
    const cleanup = logic!.attachEvents!(el, sim as any, noPins);
    expect(sim.pinManager.onPinChange).not.toHaveBeenCalled();
    expect(() => cleanup()).not.toThrow();
  });
});

// membrane-keypad behavior lives in keypad-part.test.ts — the part models the
// switch matrix from pin directions, which this file's mock simulator has no
// notion of.

// ─── rotary-dialer ────────────────────────────────────────────────────────────

describe('rotary-dialer — attachEvents', () => {
  it('initialises DIAL and PULSE HIGH (idle)', () => {
    const logic = PartSimulationRegistry.get('rotary-dialer');
    const el = makeElement();
    const sim = makeSimulator();
    logic!.attachEvents!(el, sim as any, pinMap({ DIAL: 10, PULSE: 11 }));

    expect(sim.setPinState).toHaveBeenCalledWith(10, true);
    expect(sim.setPinState).toHaveBeenCalledWith(11, true);
  });

  it('registers dial-start and dial-end event listeners', () => {
    const logic = PartSimulationRegistry.get('rotary-dialer');
    const el = makeElement();
    const sim = makeSimulator();
    logic!.attachEvents!(el, sim as any, pinMap({ DIAL: 10, PULSE: 11 }));

    expect(el.addEventListener).toHaveBeenCalledWith('dial-start', expect.any(Function));
    expect(el.addEventListener).toHaveBeenCalledWith('dial-end', expect.any(Function));
  });

  it('drives DIAL LOW on dial-start', () => {
    const logic = PartSimulationRegistry.get('rotary-dialer');
    const el = makeElement();
    const sim = makeSimulator();
    logic!.attachEvents!(el, sim as any, pinMap({ DIAL: 10, PULSE: 11 }));

    const startCb = (el.addEventListener as ReturnType<typeof vi.fn>).mock.calls.find(
      ([ev]: [string]) => ev === 'dial-start',
    )![1] as () => void;
    startCb();

    expect(sim.setPinState).toHaveBeenCalledWith(10, false); // DIAL LOW
  });

  it('schedules pulse train on dial-end', () => {
    const logic = PartSimulationRegistry.get('rotary-dialer');
    const el = makeElement();
    const sim = makeSimulator();
    logic!.attachEvents!(el, sim as any, pinMap({ DIAL: 10, PULSE: 11 }));

    const endCb = (el.addEventListener as ReturnType<typeof vi.fn>).mock.calls.find(
      ([ev]: [string]) => ev === 'dial-end',
    )![1] as (e: Event) => void;
    endCb(new CustomEvent('dial-end', { detail: { digit: 3 } }));

    // setTimeout should have been scheduled to start the pulse train
    expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 100);
  });

  it('returns no-op cleanup when pins are not connected', () => {
    const logic = PartSimulationRegistry.get('rotary-dialer');
    const el = makeElement();
    const sim = makeSimulator();
    const cleanup = logic!.attachEvents!(el, sim as any, noPins);
    expect(sim.setPinState).not.toHaveBeenCalled();
    expect(() => cleanup()).not.toThrow();
  });
});
