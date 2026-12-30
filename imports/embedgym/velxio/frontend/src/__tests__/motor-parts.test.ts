/**
 * motor-parts.test.ts
 *
 * Tests simulation logic for interactive motor/encoder components:
 *  - ky-040 rotary encoder (BasicParts.ts)
 *  - biaxial-stepper motor (BasicParts.ts)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';

// Side-effect imports — register all parts
import '../simulation/parts/BasicParts';
import '../simulation/parts/ComplexParts';
import '../simulation/parts/ChipParts';
import '../simulation/parts/SensorParts';

// ─── Mocks ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  let counter = 0;
  vi.stubGlobal('requestAnimationFrame', (_cb: FrameRequestCallback) => ++counter);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  // Allow setTimeout to be called but track it (not immediately invoked)
  vi.stubGlobal('setTimeout', vi.fn().mockReturnValue(1));
  vi.stubGlobal('clearTimeout', vi.fn());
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
    setPinState: vi.fn(),
    getClockHz: vi.fn().mockReturnValue(16_000_000),
    getCurrentCycles: vi.fn().mockReturnValue(1000),
    schedulePinChange: vi.fn(),
    cpu: { data: new Uint8Array(512).fill(0), cycles: 0 },
  };
}

const pinMap =
  (map: Record<string, number>) =>
  (name: string): number | null =>
    name in map ? map[name] : null;

const noPins = (_name: string): number | null => null;

// ─── KY-040 Rotary Encoder ────────────────────────────────────────────────────

describe('ky-040 — registration', () => {
  it('is registered in PartSimulationRegistry', () => {
    expect(PartSimulationRegistry.get('ky-040')).toBeDefined();
  });
});

describe('ky-040 — attachEvents', () => {
  it('initialises CLK, DT HIGH and SW HIGH (not pressed) on attach', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    const sim = makeSimulator();
    const element = makeElement();

    logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));

    // All three pins should have been set HIGH on init
    expect(sim.setPinState).toHaveBeenCalledWith(4, true); // SW HIGH
    expect(sim.setPinState).toHaveBeenCalledWith(2, true); // CLK HIGH (idle)
    expect(sim.setPinState).toHaveBeenCalledWith(3, true); // DT HIGH (idle)
  });

  it('registers event listeners for rotate-cw, rotate-ccw, button-press, button-release', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    const sim = makeSimulator();
    const element = makeElement();

    logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));

    const events = (element.addEventListener as ReturnType<typeof vi.fn>).mock.calls.map(
      ([event]: [string]) => event,
    );
    expect(events).toContain('rotate-cw');
    expect(events).toContain('rotate-ccw');
    expect(events).toContain('button-press');
    expect(events).toContain('button-release');
  });

  it('drops CLK first on rotate-cw (CLK leads DT for clockwise)', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    const sim = makeSimulator();
    const element = makeElement();

    const listeners: Record<string, (...args: any[]) => void> = {};
    (element.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (ev: string, handler: (...args: any[]) => void) => {
        listeners[ev] = handler;
      },
    );

    logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));
    sim.setPinState.mockClear();

    listeners['rotate-cw']?.();

    // CW: CLK is the leading edge — it falls immediately, DT follows a phase
    // later (via the scheduled/deferred path), so no immediate DT write.
    expect(sim.setPinState).toHaveBeenCalledWith(2, false); // CLK LOW first
    expect(sim.setPinState).not.toHaveBeenCalledWith(3, false); // DT still HIGH
  });

  it('drops DT first on rotate-ccw (DT leads CLK for counter-clockwise)', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    const sim = makeSimulator();
    const element = makeElement();

    const listeners: Record<string, (...args: any[]) => void> = {};
    (element.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (ev: string, handler: (...args: any[]) => void) => {
        listeners[ev] = handler;
      },
    );

    logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));
    sim.setPinState.mockClear();

    listeners['rotate-ccw']?.();

    // CCW: DT is the leading edge — it falls immediately, CLK follows a
    // phase later, so no immediate CLK write.
    expect(sim.setPinState).toHaveBeenCalledWith(3, false); // DT LOW first
    expect(sim.setPinState).not.toHaveBeenCalledWith(2, false); // CLK still HIGH
  });

  it('schedules the remaining quadrature edges on the CPU cycle clock', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    const sim = makeSimulator();
    const element = makeElement();

    const listeners: Record<string, (...args: any[]) => void> = {};
    (element.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (ev: string, handler: (...args: any[]) => void) => {
        listeners[ev] = handler;
      },
    );

    logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));
    sim.setPinState.mockClear();

    listeners['rotate-cw']?.();

    // CLK drops LOW immediately, then the remaining three quadrature edges
    // are scheduled on cycles (not setTimeout) so the CPU samples each phase.
    expect(sim.setPinState).toHaveBeenCalledWith(2, false); // CLK LOW now
    const phase = Math.round(12.5e-3 * 16_000_000); // 12.5 ms in cycles
    expect(sim.schedulePinChange).toHaveBeenCalledWith(3, false, 1000 + phase); // DT falls
    expect(sim.schedulePinChange).toHaveBeenCalledWith(2, true, 1000 + 2 * phase); // CLK rises
    expect(sim.schedulePinChange).toHaveBeenCalledWith(3, true, 1000 + 3 * phase); // DT rises
    expect(setTimeout).not.toHaveBeenCalled(); // no wall-clock fallback
  });

  it('starts a step asked for mid-detent when that detent ends', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    const sim = makeSimulator();
    const element = makeElement();

    const listeners: Record<string, (...args: any[]) => void> = {};
    (element.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (ev: string, handler: (...args: any[]) => void) => {
        listeners[ev] = handler;
      },
    );

    logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));
    listeners['rotate-cw']?.();
    sim.setPinState.mockClear();
    sim.schedulePinChange.mockClear();
    const phase = Math.round(12.5e-3 * 16_000_000);
    sim.getCurrentCycles.mockReturnValue(1000 + phase);

    listeners['rotate-cw']?.();

    // Asked one phase in, the second detent starts at the first one's end.
    expect(sim.setPinState).not.toHaveBeenCalled();
    expect(sim.schedulePinChange.mock.calls).toEqual([
      [2, false, 1000 + 4 * phase],
      [3, false, 1000 + 5 * phase],
      [2, true, 1000 + 6 * phase],
      [3, true, 1000 + 7 * phase],
    ]);
  });

  it('starts a step asked for as the previous detent ends at once on a bridge clock', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    let virtualNs = 100_000_000;
    const sendPinEventAfter = vi.fn((_pin: number, _state: boolean, delayNs: number) => {
      if (!(delayNs > 0)) throw new Error(`non-positive delay ${delayNs}`);
    });
    const { getCurrentCycles: _cycles, ...avr } = makeSimulator();
    const sim = { ...avr, getVirtualTimeNs: () => virtualNs, sendPinEventAfter };
    const element = makeElement();

    const listeners: Record<string, (...args: any[]) => void> = {};
    (element.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (ev: string, handler: (...args: any[]) => void) => {
        listeners[ev] = handler;
      },
    );

    logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));
    listeners['rotate-cw']?.();
    virtualNs = 150_000_000;
    sim.setPinState.mockClear();
    sendPinEventAfter.mockClear();

    listeners['rotate-cw']?.();

    expect(sim.setPinState).toHaveBeenCalledWith(2, false);
    expect(sendPinEventAfter.mock.calls).toEqual([
      [3, false, 12_500_000],
      [2, true, 25_000_000],
      [3, true, 37_500_000],
    ]);
  });

  it('throws on a step when the simulator cannot schedule pin changes', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    const { schedulePinChange: _unused, ...sim } = makeSimulator();
    const element = makeElement();

    const listeners: Record<string, (...args: any[]) => void> = {};
    (element.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (ev: string, handler: (...args: any[]) => void) => {
        listeners[ev] = handler;
      },
    );

    logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));

    expect(() => listeners['rotate-cw']?.()).toThrow(/schedulePinChange/);
    expect(setTimeout).not.toHaveBeenCalled();
  });

  it('drives SW pin LOW on button-press and HIGH on button-release', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    const sim = makeSimulator();
    const element = makeElement();

    const listeners: Record<string, (...args: any[]) => void> = {};
    (element.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (ev: string, handler: (...args: any[]) => void) => {
        listeners[ev] = handler;
      },
    );

    logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));
    sim.setPinState.mockClear();

    listeners['button-press']?.();
    expect(sim.setPinState).toHaveBeenCalledWith(4, false); // SW active LOW

    sim.setPinState.mockClear();
    listeners['button-release']?.();
    expect(sim.setPinState).toHaveBeenCalledWith(4, true); // SW release HIGH
  });

  it('removes all event listeners on cleanup', () => {
    const logic = PartSimulationRegistry.get('ky-040')!;
    const sim = makeSimulator();
    const element = makeElement();

    const cleanup = logic.attachEvents!(element, sim as any, pinMap({ CLK: 2, DT: 3, SW: 4 }));
    cleanup();

    expect(element.removeEventListener).toHaveBeenCalledWith('rotate-cw', expect.any(Function));
    expect(element.removeEventListener).toHaveBeenCalledWith('rotate-ccw', expect.any(Function));
    expect(element.removeEventListener).toHaveBeenCalledWith('button-press', expect.any(Function));
    expect(element.removeEventListener).toHaveBeenCalledWith(
      'button-release',
      expect.any(Function),
    );
  });
});

// ─── Biaxial Stepper Motor ────────────────────────────────────────────────────

describe('biaxial-stepper — registration', () => {
  it('is registered in PartSimulationRegistry', () => {
    expect(PartSimulationRegistry.get('biaxial-stepper')).toBeDefined();
  });
});

describe('biaxial-stepper — attachEvents', () => {
  it('registers 8 coil pin-change listeners (4 per motor)', () => {
    const logic = PartSimulationRegistry.get('biaxial-stepper')!;
    const sim = makeSimulator();
    const el = makeElement() as any;
    el.outerHandAngle = 0;
    el.innerHandAngle = 0;

    logic.attachEvents!(
      el,
      sim as any,
      pinMap({
        'A1-': 2,
        'A1+': 3,
        'B1+': 4,
        'B1-': 5,
        'A2-': 6,
        'A2+': 7,
        'B2+': 8,
        'B2-': 9,
      }),
    );

    expect(sim.pinManager.onPinChange).toHaveBeenCalledTimes(8);
  });

  it('advances outerHandAngle by 1.8° per forward step on motor 1', () => {
    const logic = PartSimulationRegistry.get('biaxial-stepper')!;
    const sim = makeSimulator();
    const el = makeElement() as any;
    el.outerHandAngle = 0;
    el.innerHandAngle = 0;

    logic.attachEvents!(
      el,
      sim as any,
      pinMap({
        'A1-': 2,
        'A1+': 3,
        'B1+': 4,
        'B1-': 5,
        'A2-': 6,
        'A2+': 7,
        'B2+': 8,
        'B2-': 9,
      }),
    );

    // Collect handlers indexed by pin number
    const handlers: Record<number, (pin: number, s: boolean) => void> = {};
    for (const [pin, handler] of sim.pinManager.onPinChange.mock.calls) {
      handlers[pin as number] = handler;
    }

    // Full-step sequence motor 1:
    // Step 0: A1+ = HIGH
    handlers[3]?.(3, true); // A1+ HIGH → step 0

    // Step 1: A1+ = LOW, B1+ = HIGH → forward step
    handlers[3]?.(3, false); // A1+ LOW
    handlers[4]?.(4, true); // B1+ HIGH → step 1

    expect(el.outerHandAngle).toBeCloseTo(1.8, 1);
  });

  it('advances innerHandAngle by 1.8° per forward step on motor 2', () => {
    const logic = PartSimulationRegistry.get('biaxial-stepper')!;
    const sim = makeSimulator();
    const el = makeElement() as any;
    el.outerHandAngle = 0;
    el.innerHandAngle = 0;

    logic.attachEvents!(
      el,
      sim as any,
      pinMap({
        'A1-': 2,
        'A1+': 3,
        'B1+': 4,
        'B1-': 5,
        'A2-': 6,
        'A2+': 7,
        'B2+': 8,
        'B2-': 9,
      }),
    );

    const handlers: Record<number, (pin: number, s: boolean) => void> = {};
    for (const [pin, handler] of sim.pinManager.onPinChange.mock.calls) {
      handlers[pin as number] = handler;
    }

    // Step 0 for motor 2: A2+ = HIGH
    handlers[7]?.(7, true);

    // Step 1 for motor 2: A2+ = LOW, B2+ = HIGH
    handlers[7]?.(7, false);
    handlers[8]?.(8, true);

    expect(el.innerHandAngle).toBeCloseTo(1.8, 1);
  });

  it('reverses outerHandAngle when motor 1 steps backwards', () => {
    const logic = PartSimulationRegistry.get('biaxial-stepper')!;
    const sim = makeSimulator();
    const el = makeElement() as any;
    el.outerHandAngle = 0;
    el.innerHandAngle = 0;

    logic.attachEvents!(
      el,
      sim as any,
      pinMap({
        'A1-': 2,
        'A1+': 3,
        'B1+': 4,
        'B1-': 5,
        'A2-': 6,
        'A2+': 7,
        'B2+': 8,
        'B2-': 9,
      }),
    );

    const handlers: Record<number, (pin: number, s: boolean) => void> = {};
    for (const [pin, handler] of sim.pinManager.onPinChange.mock.calls) {
      handlers[pin as number] = handler;
    }

    // Start at step 0: A1+ HIGH
    handlers[3]?.(3, true);

    // Step backwards to step 3: B1- HIGH, A1+ LOW → diff = -1 (= +3 mod 4)
    handlers[3]?.(3, false);
    handlers[5]?.(5, true); // B1- HIGH → step 3 (backwards from step 0)

    expect(el.outerHandAngle).toBeCloseTo(360 - 1.8, 1);
  });

  it('does nothing when no coil pins are connected', () => {
    const logic = PartSimulationRegistry.get('biaxial-stepper')!;
    const sim = makeSimulator();
    const el = makeElement() as any;
    el.outerHandAngle = 0;
    el.innerHandAngle = 0;

    logic.attachEvents!(el, sim as any, noPins);

    expect(sim.pinManager.onPinChange).not.toHaveBeenCalled();
  });
});
