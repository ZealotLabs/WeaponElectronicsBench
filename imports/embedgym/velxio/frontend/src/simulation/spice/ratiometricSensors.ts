/**
 * Analog sensor modules whose output is a fraction of their own supply.
 *
 * Each output is a 10 kΩ divider between the module's VCC and GND pins, so it
 * swings to whatever rail the module is wired to. The driving property spans
 * 0 … `fullScale` (ADC counts 0–1023 for most modules).
 */
import type { ComponentForSpice } from './types';
import type { NetLookup, SpiceEmission } from './componentToSpice';

interface RatiometricOutput {
  pin: string;
  prop: string;
  idle: number;
  fullScale: number;
  /** rising: 0 V at 0, VCC at fullScale. falling: VCC at 0, 0 V at fullScale. */
  slope: 'rising' | 'falling';
}

export const RATIOMETRIC_SENSORS: Record<string, RatiometricOutput[]> = {
  'water-level-sensor': [{ pin: 'signal', prop: 'level', idle: 0, fullScale: 1023, slope: 'rising' }],
  'ky-018-photoresistor': [{ pin: 'S', prop: 'lightLevel', idle: 512, fullScale: 1023, slope: 'falling' }],
  'ky-038-sound-sensor': [{ pin: 'A0', prop: 'soundLevel', idle: 0, fullScale: 1023, slope: 'rising' }],
  joystick: [
    { pin: 'VRx', prop: 'x', idle: 512, fullScale: 1023, slope: 'rising' },
    { pin: 'VRy', prop: 'y', idle: 512, fullScale: 1023, slope: 'rising' },
  ],
  // `voltage` is AO in volts at the module's rated 5 V supply.
  mq2: [{ pin: 'AO', prop: 'voltage', idle: 0.5, fullScale: 5, slope: 'rising' }],
};

const TRACK_OHMS = 10_000;
// A 0 Ω resistor is not a valid card; the end stops sit 1 ppm off the rail.
const END_STOP_OHMS = 0.01;

export function idleValue(metadataId: string, prop: string): number {
  const output = RATIOMETRIC_SENSORS[metadataId]?.find((o) => o.prop === prop);
  if (!output) throw new Error(`${metadataId}: no ratiometric output driven by "${prop}"`);
  return output.idle;
}

export function ratiometricSensorToSpice(
  comp: ComponentForSpice,
  netLookup: NetLookup,
): SpiceEmission | null {
  const vcc = netLookup('VCC');
  const gnd = netLookup('GND');
  if (!vcc || !gnd) return null;
  const cards: string[] = [];
  const pins = ['VCC', 'GND'];
  for (const { pin, prop, idle, fullScale, slope } of RATIOMETRIC_SENSORS[comp.metadataId]) {
    const out = netLookup(pin);
    if (!out) continue;
    const fraction = Number(comp.properties[prop] ?? idle) / fullScale;
    const ratio = slope === 'rising' ? fraction : 1 - fraction;
    cards.push(
      `R_${comp.id}_${pin}_top ${vcc} ${out} ${Math.max(END_STOP_OHMS, (1 - ratio) * TRACK_OHMS)}`,
      `R_${comp.id}_${pin}_bot ${out} ${gnd} ${Math.max(END_STOP_OHMS, ratio * TRACK_OHMS)}`,
    );
    pins.push(pin);
  }
  if (cards.length === 0) return null;
  return { cards, modelsUsed: new Set(), pins };
}
