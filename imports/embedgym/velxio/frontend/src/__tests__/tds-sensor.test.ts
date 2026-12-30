import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';
import { tdsToVolts, voltsToTds } from '../simulation/spice/tdsSensor';
import type { BoardKind } from '../types/board';
import { runNetlist } from './helpers/testSolver';

const RAILS: Array<{ boardKind: BoardKind; vccPin: string; gndPin: string; adcPin: string }> = [
  { boardKind: 'arduino-mega', vccPin: '5V', gndPin: 'GND', adcPin: 'A0' },
  { boardKind: 'nrf52840-dk', vccPin: 'VDD', gndPin: 'GND.1', adcPin: 'P0.02' },
];

function circuit(rail: (typeof RAILS)[number], properties: Record<string, unknown>) {
  const group = BOARD_PIN_GROUPS[rail.boardKind];
  const pinToBoard: Record<string, string> = { '+': rail.vccPin, '−': rail.gndPin, signal: rail.adcPin };
  return buildNetlist({
    components: [{ id: 'TDS1', metadataId: 'sen0244', properties }],
    wires: Object.entries(pinToBoard).map(([pin, boardPin]) => ({
      id: `w-${pin}`,
      start: { componentId: 'board', pinName: boardPin },
      end: { componentId: 'TDS1', pinName: pin },
    })),
    boards: [
      {
        id: 'board',
        vcc: group.vcc,
        pins: { [rail.adcPin]: { type: 'input' as const } },
        groundPinNames: group.gnd,
        vccPinNames: group.vcc_pins,
      },
    ],
    analysis: { kind: 'op' },
  });
}

describe('SEN0244 TDS conversion', () => {
  it('inverts DFRobot’s 25 °C formula', () => {
    for (const ppm of [0, 1, 150, 300, 500, 707, 1000]) {
      expect(voltsToTds(tdsToVolts(ppm))).toBeCloseTo(ppm, 6);
    }
    expect(tdsToVolts(0)).toBeCloseTo(0, 9);
    expect(tdsToVolts(1000)).toBeCloseTo(2.1584, 3);
  });

  it('rejects values outside 0–1000 ppm', () => {
    expect(() => tdsToVolts(-1)).toThrow(/0–1000 ppm/);
    expect(() => tdsToVolts(1001)).toThrow(/0–1000 ppm/);
    expect(() => tdsToVolts(NaN)).toThrow(/0–1000 ppm/);
  });
});

describe('SEN0244 signal pin', () => {
  for (const rail of RAILS) {
    for (const ppm of [0, 300, 1000]) {
      it(`is ${ppm} ppm’s absolute voltage on ${rail.boardKind}`, { timeout: 30_000 }, async () => {
        const { netlist, pinNetMap, sourcedNets } = circuit(rail, { tds: ppm });
        const net = pinNetMap.get(`board:${rail.adcPin}`)!;
        expect(sourcedNets.has(net)).toBe(true);
        const result = await runNetlist(netlist);
        // The solver's 100 MΩ per-net bleed loads the 20 kΩ output by 0.02 %.
        expect(result.dcValue(`v(${net})`)).toBeCloseTo(tdsToVolts(ppm), 3);
      });
    }
  }

  it('reads 0 ppm with no tds set', { timeout: 30_000 }, async () => {
    const { netlist, pinNetMap } = circuit(RAILS[0], {});
    const result = await runNetlist(netlist);
    expect(result.dcValue(`v(${pinNetMap.get('board:A0')})`)).toBeCloseTo(0, 6);
  });

  it('emits nothing for an unpowered module', () => {
    const nets: Record<string, string> = { signal: 'n0', '−': '0' };
    const emission = componentToSpice(
      { id: 'TDS1', metadataId: 'sen0244', properties: { tds: 500 } },
      (pin) => nets[pin] ?? null,
      { vcc: 5 },
    );
    expect(emission).toBeNull();
  });
});
