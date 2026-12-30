/**
 * LED `value` / `brightness` follow the anode drive, not the solved current:
 * a PWM duty reports `brightness = duty`, a held level reports 1 / 0. The
 * SPICE forward current only destroys the LED on a fault. Uses an upper-case
 * id (`L1`, what every testbench circuit uses) because the branch-current
 * store keys are lower-cased by ngspice — the fault check must still find it.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { useElectricalStore } from '../store/useElectricalStore';
import { branchCurrentKey, senseCurrentKey } from '../simulation/spice/componentToSpice';
import '../simulation/parts/BasicParts';

function attachLed(id: string) {
  const el = { value: false, brightness: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const pinManager = {
    onPinChange: vi.fn().mockReturnValue(() => {}),
    onPwmChange: vi.fn().mockReturnValue(() => {}),
  };
  const pins: Record<string, number> = { A: 13, C: -1 };
  PartSimulationRegistry.get('led')!.attachEvents!(
    el as unknown as HTMLElement,
    { pinManager } as any,
    (name: string) => (name in pins ? pins[name] : null),
    id,
  );
  const level = pinManager.onPinChange.mock.calls.find((c) => c[0] === 13)![1];
  const duty = pinManager.onPwmChange.mock.calls.find((c) => c[0] === 13)![1];
  return {
    el,
    setLevel: (high: boolean) => level(13, high),
    setDuty: (d: number) => duty(13, d),
  };
}

describe('branch-current keys', () => {
  it('lower-case the source name the way ngspice reports it', () => {
    expect(senseCurrentKey('L1')).toBe('v_l1_sense');
    expect(branchCurrentKey('V_Bat1')).toBe('v_bat1');
  });
});

describe('LED L1 — brightness is duty / level, current only faults', () => {
  afterEach(() => {
    useElectricalStore.setState({ branchCurrents: {} });
  });

  it('reports the PWM duty as brightness with value true', () => {
    const led = attachLed('L1');
    // A solved 6.8 mA (3.3 V / 220 Ω) must not leak into brightness.
    useElectricalStore.setState({ branchCurrents: { v_l1_sense: 0.0068 } });
    led.setDuty(0.25);
    expect(led.el.brightness).toBe(0.25);
    expect(led.el.value).toBe(true);
  });

  it('reports 0 / false at duty 0 with the pin low', () => {
    const led = attachLed('L1');
    useElectricalStore.setState({ branchCurrents: { v_l1_sense: 0 } });
    led.setDuty(0.25);
    led.setDuty(0);
    led.setLevel(false);
    expect(led.el.brightness).toBe(0);
    expect(led.el.value).toBe(false);
  });

  it('reports 1 / true for a DC-high pin whatever the solved current', () => {
    const led = attachLed('L1');
    useElectricalStore.setState({ branchCurrents: { v_l1_sense: 0.0146 } }); // 5 V / 220 Ω
    led.setLevel(true);
    expect(led.el.brightness).toBe(1);
    expect(led.el.value).toBe(true);
  });

  it('still burns out on the lower-cased key for an upper-case id', () => {
    const led = attachLed('L1');
    led.setLevel(true);
    expect(led.el.value).toBe(true);
    useElectricalStore.setState({ branchCurrents: { v_l1_sense: 4.6 } });
    expect(led.el.value).toBe(false);
    expect(led.el.brightness).toBe(0);
  });
});
