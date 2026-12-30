import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';
import { RATIOMETRIC_SENSORS, idleValue } from '../simulation/spice/ratiometricSensors';
import type { BoardKind } from '../types/board';
import { runNetlist } from './helpers/testSolver';
import { clearPhysicalPinDrives, setPhysicalPinDrive } from '../simulation/PhysicalPinDrives';

const RAILS: Array<{ boardKind: BoardKind; vccPin: string; gndPin: string; adcPins: string[] }> = [
  { boardKind: 'arduino-mega', vccPin: '5V', gndPin: 'GND', adcPins: ['A0', 'A1'] },
  { boardKind: 'nrf52840-dk', vccPin: 'VDD', gndPin: 'GND.1', adcPins: ['P0.02', 'P0.03'] },
];

function circuit(
  metadataId: string,
  rail: (typeof RAILS)[number],
  properties: Record<string, unknown>,
  extraPins: Record<string, string> = {},
) {
  const group = BOARD_PIN_GROUPS[rail.boardKind];
  const outputs = RATIOMETRIC_SENSORS[metadataId];
  const pinToBoard: Record<string, string> = { VCC: rail.vccPin, GND: rail.gndPin, ...extraPins };
  outputs.forEach((o, i) => (pinToBoard[o.pin] = rail.adcPins[i]));
  return buildNetlist({
    components: [{ id: 'S1', metadataId, properties }],
    wires: Object.entries(pinToBoard).map(([pin, boardPin]) => ({
      id: `w-${pin}`,
      start: { componentId: 'board', pinName: boardPin },
      end: { componentId: 'S1', pinName: pin },
    })),
    boards: [
      {
        id: 'board',
        vcc: group.vcc,
        pins: Object.fromEntries(
          [...rail.adcPins, ...Object.values(extraPins)].map((p) => [p, { type: 'input' as const }]),
        ),
        groundPinNames: group.gnd,
        vccPinNames: group.vcc_pins,
      },
    ],
    analysis: { kind: 'op' },
  });
}

describe('ratiometric sensor outputs follow the supply rail', () => {
  for (const rail of RAILS) {
    const vcc = BOARD_PIN_GROUPS[rail.boardKind].vcc;
    for (const [metadataId, outputs] of Object.entries(RATIOMETRIC_SENSORS)) {
      for (const fraction of [0, 0.5, 1]) {
        it(`${metadataId} at ${fraction} of full scale on ${rail.boardKind} (${vcc} V)`, { timeout: 30_000 }, async () => {
          const properties = Object.fromEntries(outputs.map((o) => [o.prop, fraction * o.fullScale]));
          const { netlist, pinNetMap } = circuit(metadataId, rail, properties);
          const result = await runNetlist(netlist);
          outputs.forEach((o, i) => {
            const net = pinNetMap.get(`board:${rail.adcPins[i]}`)!;
            const ratio = o.slope === 'rising' ? fraction : 1 - fraction;
            expect(result.dcValue(`v(${net})`)).toBeCloseTo(vcc * ratio, 4);
          });
        });
      }
    }
  }

  it('an output with no driving property sits at its idle level', { timeout: 30_000 }, async () => {
    const { netlist, pinNetMap } = circuit('ky-018-photoresistor', RAILS[1], {});
    const result = await runNetlist(netlist);
    const idle = idleValue('ky-018-photoresistor', 'lightLevel');
    expect(result.dcValue(`v(${pinNetMap.get('board:P0.02')})`)).toBeCloseTo(3.3 * (1 - idle / 1023), 4);
  });
});

describe('ratiometric sensor netlist', () => {
  it('leaves the digital pins part-driven', () => {
    const mic = circuit('ky-038-sound-sensor', RAILS[0], {}, { D0: '7' });
    expect(mic.sourcedNets.has(mic.pinNetMap.get('board:A0')!)).toBe(true);
    expect(mic.sourcedNets.has(mic.pinNetMap.get('board:7')!)).toBe(false);

    const gas = circuit('mq2', RAILS[0], {}, { DO: '5' });
    expect(gas.sourcedNets.has(gas.pinNetMap.get('board:A0')!)).toBe(true);
    expect(gas.sourcedNets.has(gas.pinNetMap.get('board:5')!)).toBe(false);

    const joystick = circuit('joystick', RAILS[0], {}, { SW: '7' });
    expect(joystick.sourcedNets.has(joystick.pinNetMap.get('board:A1')!)).toBe(true);
    expect(joystick.sourcedNets.has(joystick.pinNetMap.get('board:7')!)).toBe(false);
  });

  it('stamps an mq2 DO physical drive next to the AO divider', { timeout: 30_000 }, async () => {
    setPhysicalPinDrive('S1', 'DO', 'mq2', { voltage: 0, resistance: 50 });
    try {
      const gas = circuit('mq2', RAILS[0], { voltage: 3 }, { DO: '5' });
      const doNet = gas.pinNetMap.get('board:5')!;
      expect(gas.sourcedNets.has(doNet)).toBe(true);
      const result = await runNetlist(gas.netlist);
      expect(result.dcValue(`v(${doNet})`)).toBeCloseTo(0, 6);
      expect(result.dcValue(`v(${gas.pinNetMap.get('board:A0')})`)).toBeCloseTo(3, 4);
    } finally {
      clearPhysicalPinDrives('S1');
    }
  });

  it('emits nothing for a module with no supply', () => {
    const nets: Record<string, string> = { signal: 'n0', GND: '0' };
    const emission = componentToSpice(
      { id: 'W1', metadataId: 'water-level-sensor', properties: { level: 1023 } },
      (pin) => nets[pin] ?? null,
      { vcc: 5 },
    );
    expect(emission).toBeNull();
  });

  it('raises for a property that drives no output', () => {
    expect(() => idleValue('joystick', 'pressed')).toThrow(/no ratiometric output/);
  });
});
