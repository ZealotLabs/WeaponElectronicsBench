/**
 * DFRobot Gravity analog TDS sensor (SEN0244) output stage.
 *
 * The board runs its probe drive and rectifier from its own 3.0 V LDO and
 * −3.0 V charge pump, so the signal pin does not track the supply: it is an
 * absolute voltage (0–2.3 V) referenced to the board's `−` pin, present only
 * while `+` and `−` are both wired. The rectifier reaches the pin through the
 * schematic's R9 + R8 (2 × 10 kΩ) filter, modelled as its DC source resistance.
 *
 * `tds` (ppm, 25 °C) sets the voltage that DFRobot's conversion maps back to it:
 * TDS = (133.42·V³ − 255.86·V² + 857.39·V) · 0.5.
 */
import type { ComponentForSpice } from './types';
import type { NetLookup, SpiceEmission } from './componentToSpice';
import { sanitizeSpiceId } from './NetlistBuilder';

export const TDS_MAX_PPM = 1000;
const OUTPUT_OHMS = 20_000;
const OUTPUT_MAX_VOLTS = 2.3;

export function voltsToTds(volts: number): number {
  return (133.42 * volts ** 3 - 255.86 * volts ** 2 + 857.39 * volts) * 0.5;
}

/** Inverse of `voltsToTds`, which is strictly increasing (its derivative has no real root). */
export function tdsToVolts(ppm: number): number {
  if (!(ppm >= 0 && ppm <= TDS_MAX_PPM)) {
    throw new Error(`sen0244: tds must be 0–${TDS_MAX_PPM} ppm, got ${ppm}`);
  }
  let low = 0;
  let high = OUTPUT_MAX_VOLTS;
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (voltsToTds(mid) < ppm) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

export function tdsSensorToSpice(comp: ComponentForSpice, netLookup: NetLookup): SpiceEmission | null {
  const supply = netLookup('+');
  const ground = netLookup('−');
  const out = netLookup('signal');
  if (!supply || !ground || !out) return null;
  const id = sanitizeSpiceId(comp.id);
  const volts = tdsToVolts(Number(comp.properties.tds ?? 0));
  return {
    cards: [`V_${id}_signal ${id}_signal_src ${ground} DC ${volts}`, `R_${id}_signal ${id}_signal_src ${out} ${OUTPUT_OHMS}`],
    modelsUsed: new Set(),
    pins: ['−', 'signal'],
  };
}
