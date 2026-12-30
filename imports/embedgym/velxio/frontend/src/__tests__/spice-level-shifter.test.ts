/**
 * The 4-channel BSS138 level shifter on real ngspice: the device against
 * onsemi datasheet points, then translation in both directions on an
 * ESP32-S3 netlist (HV on the board's 5V, LV on 3V3.1).
 */
import { describe, it, expect } from 'vitest';
import { runNetlist } from './helpers/testSolver';
import { BSS138_MODEL } from '../simulation/spice/componentToSpice';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { boardForSpice } from '../simulation/spice/storeAdapter';
import { CircuitError } from '../simulation/spice/CircuitError';
import type { PinSourceState } from '../simulation/spice/types';

const solveDevice = async (cards: string[], probe: string) =>
  (await runNetlist(['* bss138', ...cards, BSS138_MODEL, '.op', '.end'].join('\n'))).dcValue(probe);
const drainCurrent = async (vgs: number, vds: number) =>
  Math.abs(await solveDevice([`Vg g 0 DC ${vgs}`, `Vd d 0 DC ${vds}`, 'M1 d g 0 MBSS138'], 'i(vd)'));

describe('BSS138 model', () => {
  it('matches the datasheet threshold, on-resistance and body diode', { timeout: 30_000 }, async () => {
    // VGS(th) 0.8–1.5 V (typ 1.3) at ID = 1 mA, VDS = VGS.
    expect(await drainCurrent(0.8, 0.8)).toBeLessThan(1e-3);
    expect(await drainCurrent(1.5, 1.5)).toBeGreaterThan(1e-3);
    expect(await drainCurrent(1.2, 1.2)).toBeLessThan(1e-3);
    expect(await drainCurrent(1.3, 1.3)).toBeGreaterThan(1e-3);
    // RDS(on) typ ≈ 1 Ω at VGS 4.5 V, max 6 Ω.
    const rds = 0.1 / (await drainCurrent(4.5, 0.1));
    expect(rds).toBeGreaterThan(0.7);
    expect(rds).toBeLessThan(1.5);
    // Body diode VSD typ 0.8 V, max 1.4 V at IS = 0.44 A.
    const vsd = await solveDevice(['I1 0 s DC 0.44', 'M1 0 0 s MBSS138'], 'v(s)');
    expect(vsd).toBeGreaterThan(0.7);
    expect(vsd).toBeLessThan(1.4);
  });
});

type Wire = [string, string, string, string];
const shifterSupply: Wire[] = [
  ['esp', '5V', 'ls', 'HV'],
  ['esp', '3V3.1', 'ls', 'LV'],
  ['esp', 'GND.1', 'ls', 'GND.1'],
];

function shifterCircuit(extra: Wire[], pins: Record<string, PinSourceState> = {}, supply = shifterSupply) {
  return buildNetlist({
    components: [
      { id: 'ls', metadataId: 'level-shifter', properties: {} },
      { id: 'load', metadataId: 'resistor', properties: { value: '1Meg' } },
      { id: 'pull', metadataId: 'resistor', properties: { value: '25' } },
    ],
    wires: [...supply, ...extra].map(([a, ap, b, bp], i) => ({
      id: `w${i}`, start: { componentId: a, pinName: ap }, end: { componentId: b, pinName: bp },
    })),
    boards: [boardForSpice('esp', 'esp32-s3', pins)],
    analysis: { kind: 'op' },
  });
}

async function volts(circuit: ReturnType<typeof shifterCircuit>, pin: string) {
  const net = circuit.pinNetMap.get(pin);
  if (!net) throw new Error(`${pin} has no net`);
  return (await runNetlist(circuit.netlist)).dcValue(`v(${net})`);
}

describe('level-shifter translation', () => {
  // LV1 on MCU GPIO 4; HV1 into a 1 MΩ 5 V-side input load.
  const lvDriven: Wire[] = [['esp', '4', 'ls', 'LV1'], ['ls', 'HV1', 'load', '1'], ['load', '2', 'esp', 'GND.1']];

  it('idles both sides at their own rail', { timeout: 30_000 }, async () => {
    const circuit = shifterCircuit(lvDriven, { '4': { type: 'input' } });
    expect(circuit.sourcedNets.has(circuit.pinNetMap.get('esp:4')!)).toBe(true);
    expect(await volts(circuit, 'esp:4')).toBeCloseTo(3.3, 2);
    expect(await volts(circuit, 'load:1')).toBeGreaterThan(4.9);
  });

  it('carries an MCU output LV → HV', { timeout: 30_000 }, async () => {
    expect(await volts(shifterCircuit(lvDriven, { '4': { type: 'digital', v: 0 } }), 'load:1')).toBeLessThan(0.1);
    expect(await volts(shifterCircuit(lvDriven, { '4': { type: 'digital', v: 3.3 } }), 'load:1')).toBeGreaterThan(4.9);
  });

  it('carries a 5 V-side open-drain LOW HV → LV and leaves other channels alone', { timeout: 30_000 }, async () => {
    const hvDriven: Wire[] = [['esp', '5', 'ls', 'LV2'], ['esp', '6', 'ls', 'LV3'], ['ls', 'HV2', 'pull', '1'], ['pull', '2', 'esp', 'GND.1']];
    const circuit = shifterCircuit(hvDriven, { '5': { type: 'input' }, '6': { type: 'input' } });
    expect(await volts(circuit, 'esp:5')).toBeLessThan(0.4);
    expect(await volts(circuit, 'esp:6')).toBeCloseTo(3.3, 2);
  });

  it('rejects a wired channel without both supplies, a grounded supply and swapped supplies', () => {
    const channel: Wire[] = [['esp', '4', 'ls', 'LV1']];
    expect(() => shifterCircuit(channel, {}, shifterSupply.slice(1))).toThrow(CircuitError);
    expect(() => shifterCircuit(channel, {}, shifterSupply.slice(1))).toThrow('LV1 is wired, so HV and LV must both be wired');
    expect(() => shifterCircuit(channel, {}, [['esp', 'GND.2', 'ls', 'HV'], ['esp', '3V3.1', 'ls', 'LV']])).toThrow('HV is wired to GND');
    expect(() => shifterCircuit(channel, {}, [['esp', '3V3.1', 'ls', 'HV'], ['esp', '5V', 'ls', 'LV']]))
      .toThrow('HV (3.3 V) is below LV (5 V); HV and LV are swapped');
  });

  it('emits nothing with no channel wired', () => {
    expect(shifterCircuit([]).netlist).not.toMatch(/MBSS138/);
  });
});
