// @vitest-environment jsdom
/**
 * Buzzer part on a real wokwi-buzzer. `hasSignal` is a Lit reactive property
 * the part replaces with a read-time getter; Lit's dev build rejects an own
 * property shadowing a reactive one during the first update, which then never
 * completes, so the getter may only appear once that update is done.
 */
import { it, expect, vi } from 'vitest';
import '@wokwi/elements';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ComplexParts';

type BuzzerEl = HTMLElement & {
  hasSignal: boolean;
  hasUpdated: boolean;
  updateComplete: Promise<boolean>;
};

function attach(el: BuzzerEl): () => void {
  const sim = {
    cpu: { data: new Uint8Array(512), cycles: 0 },
    getCurrentCycles: () => 0,
    getClockHz: () => 16_000_000,
    pinManager: { onPwmChange: vi.fn(() => () => {}), onPinChange: vi.fn(() => () => {}) },
  };
  return PartSimulationRegistry.get('buzzer')!.attachEvents!(
    el,
    sim as never,
    (name: string) => (name === '1' ? 11 : null),
    'buzzer1',
  );
}

const newBuzzer = () => document.createElement('wokwi-buzzer') as BuzzerEl;
const ownGetter = (el: BuzzerEl) => Object.getOwnPropertyDescriptor(el, 'hasSignal')?.get;

it('attached before its first update, the element still updates and gets the getter', async () => {
  const el = newBuzzer();
  document.body.appendChild(el);
  const cleanup = attach(el);
  await el.updateComplete;
  expect(el.hasUpdated).toBe(true);
  expect(ownGetter(el)).toBeTypeOf('function');
  expect(el.hasSignal).toBe(false);
  cleanup();
  expect(Object.hasOwn(el, 'hasSignal')).toBe(false);
  el.remove();
});

it('attached after its first update, the getter is installed at once', async () => {
  const el = newBuzzer();
  document.body.appendChild(el);
  await el.updateComplete;
  const cleanup = attach(el);
  expect(ownGetter(el)).toBeTypeOf('function');
  cleanup();
  el.remove();
});

it('detached before its first update, nothing is installed', async () => {
  const el = newBuzzer();
  document.body.appendChild(el);
  attach(el)();
  await el.updateComplete;
  expect(Object.hasOwn(el, 'hasSignal')).toBe(false);
  el.remove();
});
