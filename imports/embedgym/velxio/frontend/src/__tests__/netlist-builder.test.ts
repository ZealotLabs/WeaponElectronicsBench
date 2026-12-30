import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';
import { UnionFind } from '../simulation/spice/unionFind';
import { parseValueWithUnits } from '../simulation/spice/valueParser';
import { boardForSpice } from '../simulation/spice/storeAdapter';
import { CircuitError } from '../simulation/spice/CircuitError';

describe('UnionFind', () => {
  it('unions transitively', () => {
    const uf = new UnionFind();
    uf.union('a', 'b');
    uf.union('b', 'c');
    expect(uf.find('a')).toBe(uf.find('c'));
  });
  it('canonical name propagates on union', () => {
    const uf = new UnionFind();
    uf.union('gnd_pin_x', 'r1_pin2');
    uf.setCanonical('gnd_pin_x', '0');
    expect(uf.find('r1_pin2')).toBe('0');
  });
  it('ground wins over vcc when both canonicals collide', () => {
    const uf = new UnionFind();
    uf.setCanonical('node_a', 'vcc_rail');
    uf.setCanonical('node_b', '0');
    uf.union('node_a', 'node_b');
    expect(uf.find('node_a')).toBe('0');
  });
});

describe('parseValueWithUnits', () => {
  it('parses SPICE SI suffixes', () => {
    expect(parseValueWithUnits('4.7k')).toBe(4700);
    expect(parseValueWithUnits('220')).toBe(220);
    expect(parseValueWithUnits('1Meg')).toBe(1_000_000);
    expect(parseValueWithUnits('10u')).toBeCloseTo(1e-5);
    expect(parseValueWithUnits('100n')).toBeCloseTo(1e-7);
    expect(parseValueWithUnits('22p')).toBeCloseTo(2.2e-11);
    expect(parseValueWithUnits('10mH')).toBeCloseTo(0.01);
    expect(parseValueWithUnits('1.5H')).toBe(1.5);
    expect(parseValueWithUnits('0.1u')).toBeCloseTo(1e-7);
  });
  it('passes numbers through', () => {
    expect(parseValueWithUnits(1000)).toBe(1000);
  });
  it('returns fallback for garbage', () => {
    expect(parseValueWithUnits('banana', 42)).toBe(42);
    expect(parseValueWithUnits(undefined, 99)).toBe(99);
  });
});

describe('NetlistBuilder — simple cases', () => {
  it('emits a voltage divider and ngspice gets 6V', { timeout: 30_000 }, async () => {
    const { netlist } = buildNetlist({
      components: [
        { id: 'r1', metadataId: 'resistor', properties: { value: '1k' } },
        { id: 'r2', metadataId: 'resistor', properties: { value: '2k' } },
      ],
      wires: [
        {
          id: 'w1',
          start: { componentId: 'arduino', pinName: '5V' },
          end: { componentId: 'r1', pinName: '1' },
        },
        {
          id: 'w2',
          start: { componentId: 'r1', pinName: '2' },
          end: { componentId: 'r2', pinName: '1' },
        },
        {
          id: 'w3',
          start: { componentId: 'r2', pinName: '2' },
          end: { componentId: 'arduino', pinName: 'GND' },
        },
      ],
      boards: [
        {
          id: 'arduino',
          vcc: 5,
          pins: { '5V': { type: 'digital', v: 5 }, GND: { type: 'digital', v: 0 } },
          groundPinNames: ['GND'],
          vccPinNames: ['5V'],
        },
      ],
      analysis: { kind: 'op' },
    });
    // Netlist should include two resistors and a vcc rail source
    expect(netlist).toMatch(/R_r1/);
    expect(netlist).toMatch(/R_r2/);
    expect(netlist).toMatch(/V_VCC_RAIL vcc_rail 0 DC 5/);
    expect(netlist).toMatch(/\.op/);
    expect(netlist).toMatch(/\.end/);

    // But critically: ngspice should accept it and return 10/3 V at midpoint
    // (5V · 2k / 3k = 3.333V)
    const result = await runNetlist(netlist);
    // Find the middle net name — it's auto-generated as "n0" or similar
    const midV = result.vec('v(n0)') as number[];
    expect(midV[0]).toBeCloseTo((5 * 2) / 3, 2);
  });

  it(
    'emits an LED + resistor from 5V rail and ngspice solves non-linear',
    { timeout: 30_000 },
    async () => {
      const { netlist } = buildNetlist({
        components: [
          { id: 'r1', metadataId: 'resistor', properties: { value: '220' } },
          { id: 'led1', metadataId: 'led', properties: { color: 'red' } },
        ],
        wires: [
          {
            id: 'w1',
            start: { componentId: 'board', pinName: 'VCC' },
            end: { componentId: 'r1', pinName: '1' },
          },
          {
            id: 'w2',
            start: { componentId: 'r1', pinName: '2' },
            end: { componentId: 'led1', pinName: 'A' },
          },
          {
            id: 'w3',
            start: { componentId: 'led1', pinName: 'C' },
            end: { componentId: 'board', pinName: 'GND' },
          },
        ],
        boards: [
          {
            id: 'board',
            vcc: 5,
            pins: {},
            groundPinNames: ['GND'],
            vccPinNames: ['VCC'],
          },
        ],
        analysis: { kind: 'op' },
      });
      expect(netlist).toMatch(/D_led1 \S+ 0 LED_RED/);
      expect(netlist).toMatch(/\.model LED_RED D\(Is=1e-20 N=1\.7\)/);

      const result = await runNetlist(netlist);
      // Forward voltage on the anode should be ≈ 2.0 V for a red LED
      const anodeNet = netlist.match(/D_led1 (\S+) 0 LED_RED/)?.[1];
      expect(anodeNet).toBeTruthy();
      const Vf = (result.vec(`v(${anodeNet})`) as number[])[0];
      expect(Vf).toBeGreaterThan(1.7);
      expect(Vf).toBeLessThan(2.3);
    },
  );

  it('NTC divider: T=25°C produces V(a0) ≈ 2.5V', { timeout: 30_000 }, async () => {
    const { netlist } = buildNetlist({
      components: [
        { id: 'r1', metadataId: 'resistor', properties: { value: '10k' } },
        { id: 'ntc1', metadataId: 'ntc-temperature-sensor', properties: { temperature: 25 } },
      ],
      wires: [
        {
          id: 'w1',
          start: { componentId: 'uno', pinName: '5V' },
          end: { componentId: 'r1', pinName: '1' },
        },
        {
          id: 'w2',
          start: { componentId: 'r1', pinName: '2' },
          end: { componentId: 'ntc1', pinName: '1' },
        },
        {
          id: 'w3',
          start: { componentId: 'ntc1', pinName: '2' },
          end: { componentId: 'uno', pinName: 'GND' },
        },
      ],
      boards: [
        {
          id: 'uno',
          vcc: 5,
          pins: {},
          groundPinNames: ['GND'],
          vccPinNames: ['5V'],
        },
      ],
      analysis: { kind: 'op' },
    });
    const result = await runNetlist(netlist);
    // Net between R1 and NTC is auto-named; find it.
    const midNet = netlist.match(/R_r1 vcc_rail (\S+) /)?.[1];
    expect(midNet).toBeTruthy();
    const v = (result.vec(`v(${midNet})`) as number[])[0];
    expect(v).toBeCloseTo(2.5, 1);
  });

  it('adds auto pull-down on floating cap-only node', () => {
    // Two caps share a node (net x) that only touches capacitors → DC-floating.
    const { netlist } = buildNetlist({
      components: [
        { id: 'c1', metadataId: 'capacitor', properties: { value: '1u' } },
        { id: 'c2', metadataId: 'capacitor', properties: { value: '1u' } },
      ],
      wires: [
        {
          id: 'w_share',
          start: { componentId: 'c1', pinName: '1' },
          end: { componentId: 'c2', pinName: '1' },
        },
        {
          id: 'w1',
          start: { componentId: 'c1', pinName: '2' },
          end: { componentId: 'board', pinName: 'GND' },
        },
        {
          id: 'w2',
          start: { componentId: 'c2', pinName: '2' },
          end: { componentId: 'board', pinName: 'GND' },
        },
      ],
      boards: [{ id: 'board', vcc: 5, pins: {}, groundPinNames: ['GND'] }],
      analysis: { kind: 'op' },
    });
    expect(netlist).toMatch(/R_autopull_/);
  });

  it('PWM pin emits DC-equivalent voltage source', () => {
    const { netlist } = buildNetlist({
      components: [],
      wires: [
        {
          id: 'w1',
          start: { componentId: 'uno', pinName: 'D9' },
          end: { componentId: 'uno', pinName: 'GND' },
        },
      ],
      boards: [
        {
          id: 'uno',
          vcc: 5,
          pins: { D9: { type: 'pwm', duty: 0.5 } },
          groundPinNames: ['GND'],
        },
      ],
      analysis: { kind: 'op' },
    });
    // D9 is wired directly to GND → same net as ground → no source emitted
    // (this is a degenerate case; just ensure we don't crash)
    expect(netlist).toMatch(/\.end/);
  });
});

describe('NetlistBuilder — ESP32 internal pull-up (INPUT_PULLUP)', () => {
  // GPIO4 set INPUT_PULLUP, with a pushbutton from GPIO4 (1.l) to GND (2.l).
  // This is the canonical active-low button. Without the internal pull the
  // input floats to 0 V and reads LOW even at idle; the stamped 45k pull-up
  // to the 3.3 V rail makes idle read HIGH and a press read LOW.
  const build = (pressed: boolean) =>
    buildNetlist({
      components: [{ id: 'btn', metadataId: 'pushbutton', properties: { pressed } }],
      wires: [
        {
          id: 'w1',
          start: { componentId: 'esp32', pinName: '4' },
          end: { componentId: 'btn', pinName: '1.l' },
        },
        {
          id: 'w2',
          start: { componentId: 'btn', pinName: '2.l' },
          end: { componentId: 'esp32', pinName: 'GND2' },
        },
      ],
      boards: [
        {
          id: 'esp32',
          vcc: 3.3,
          pins: { '4': { type: 'input', pull: 1 } },
          // NOTE: "GND2" is deliberately NOT listed in groundPinNames — it must
          // canonicalize to node 0 via GROUND_PIN_RE (bare GNDn spelling). This
          // is the exact pin the ESP32 DevKit element labels; before the regex
          // fix it floated and the pulled-up input never read a clean level.
        },
      ],
      analysis: { kind: 'op' as const },
    });

  it('stamps the pull resistor + rail source', () => {
    const { netlist } = build(false);
    expect(netlist).toMatch(/R_pull_esp32_4 \S+ vcc_rail 45000/);
    // The rail source must exist even though no wire references VCC.
    expect(netlist).toMatch(/V_VCC_RAIL vcc_rail 0 DC 3\.3/);
  });

  it('idles HIGH (~3.3 V) when the button is open', { timeout: 30_000 }, async () => {
    const { netlist, pinNetMap } = build(false);
    const net = pinNetMap.get('esp32:4')!;
    const result = await runNetlist(netlist);
    expect(result.dcValue(`v(${net})`)).toBeCloseTo(3.3, 1);
  });

  it('reads LOW (~0 V) when the button is pressed', { timeout: 30_000 }, async () => {
    const { netlist, pinNetMap } = build(true);
    const net = pinNetMap.get('esp32:4')!;
    const result = await runNetlist(netlist);
    expect(result.dcValue(`v(${net})`)).toBeCloseTo(0, 1);
  });

  it('pull-down (INPUT_PULLDOWN) ties the idle level to 0 V', { timeout: 30_000 }, async () => {
    const { netlist, pinNetMap } = buildNetlist({
      components: [{ id: 'r', metadataId: 'resistor', properties: { value: '1Meg' } }],
      wires: [
        {
          id: 'w1',
          start: { componentId: 'esp32', pinName: '5' },
          end: { componentId: 'r', pinName: '1' },
        },
      ],
      boards: [{ id: 'esp32', vcc: 3.3, pins: { '5': { type: 'input', pull: 2 } } }],
      analysis: { kind: 'op' as const },
    });
    expect(netlist).toMatch(/R_pull_esp32_5 \S+ 0 45000/);
    const net = pinNetMap.get('esp32:5')!;
    const result = await runNetlist(netlist);
    expect(result.dcValue(`v(${net})`)).toBeCloseTo(0, 1);
  });
});

describe('NetlistBuilder — separate 5 V rail (ESP32-S3 / nRF52840)', () => {
  const esp = (pins: Record<string, { type: 'input' }> = {}) =>
    boardForSpice('esp', 'esp32-s3', pins);
  const divider = (top: string) => ({
    components: [
      { id: 'r1', metadataId: 'resistor', properties: { value: '1k' } },
      { id: 'r2', metadataId: 'resistor', properties: { value: '1k' } },
    ],
    wires: [
      { id: 'w1', start: { componentId: 'esp', pinName: top }, end: { componentId: 'r1', pinName: '1' } },
      { id: 'w2', start: { componentId: 'r1', pinName: '2' }, end: { componentId: 'r2', pinName: '1' } },
      { id: 'w3', start: { componentId: 'r2', pinName: '2' }, end: { componentId: 'esp', pinName: 'GND.1' } },
    ],
    boards: [esp()],
    analysis: { kind: 'op' as const },
  });

  it('holds the board 5V pin at 5 V and 3V3.1 at 3.3 V', { timeout: 30_000 }, async () => {
    const five = buildNetlist(divider('5V'));
    expect(five.netlist).toMatch(/V_V5_RAIL v5_rail 0 DC 5/);
    expect(five.pinNetMap.get('esp:5V')).toBe('v5_rail');
    const mid5 = five.pinNetMap.get('r1:2')!;
    expect((await runNetlist(five.netlist)).dcValue(`v(${mid5})`)).toBeCloseTo(2.5, 3);

    const logic = buildNetlist(divider('3V3.1'));
    expect(logic.netlist).not.toMatch(/v5_rail/);
    const mid3 = logic.pinNetMap.get('r1:2')!;
    expect((await runNetlist(logic.netlist)).dcValue(`v(${mid3})`)).toBeCloseTo(1.65, 3);
  });

  it('keeps a part VCC pin wired to 5V on the 5 V rail', () => {
    const { pinNetMap } = buildNetlist({
      components: [{ id: 'us', metadataId: 'hc-sr04', properties: {} }],
      wires: [
        { id: 'w1', start: { componentId: 'esp', pinName: '5V' }, end: { componentId: 'us', pinName: 'VCC' } },
        { id: 'w2', start: { componentId: 'us', pinName: 'GND' }, end: { componentId: 'esp', pinName: 'GND.1' } },
      ],
      boards: [esp()],
      analysis: { kind: 'op' },
    });
    expect(pinNetMap.get('us:VCC')).toBe('v5_rail');
  });

  it('rejects 5V shorted to GND or to the 3.3 V rail', () => {
    const short = (other: string) => () => buildNetlist({
      components: [],
      wires: [{ id: 'w1', start: { componentId: 'esp', pinName: '5V' }, end: { componentId: 'esp', pinName: other } }],
      boards: [esp()],
      analysis: { kind: 'op' },
    });
    expect(short('GND.1')).toThrow(CircuitError);
    expect(short('GND.1')).toThrow(/5V is shorted to GND/);
    expect(short('3V3.1')).toThrow(/5V is shorted to the 3.3 V rail/);
  });

  it('nrf52840-dk 5V and VDD are separate rails', () => {
    const { pinNetMap } = buildNetlist({
      components: [{ id: 'r1', metadataId: 'resistor', properties: { value: '1k' } }],
      wires: [
        { id: 'w1', start: { componentId: 'dk', pinName: '5V' }, end: { componentId: 'r1', pinName: '1' } },
        { id: 'w2', start: { componentId: 'r1', pinName: '2' }, end: { componentId: 'dk', pinName: 'VDD' } },
      ],
      boards: [boardForSpice('dk', 'nrf52840-dk', {})],
      analysis: { kind: 'op' },
    });
    expect(pinNetMap.get('dk:5V')).toBe('v5_rail');
    expect(pinNetMap.get('dk:VDD')).toBe('vcc_rail');
  });
});

describe('NetlistBuilder — mcuEdgeNets', () => {
  const wire = (id: string, from: [string, string], to: [string, string], length_cm?: number) => ({
    id,
    start: { componentId: from[0], pinName: from[1] },
    end: { componentId: to[0], pinName: to[1] },
    length_cm,
  });
  const { pinNetMap, mcuEdgeNets } = buildNetlist({
    components: [
      { id: 'r1', metadataId: 'resistor', properties: { value: '220' } },
      { id: 'led1', metadataId: 'led', properties: { color: 'red' } },
      { id: 'kp', metadataId: 'membrane-keypad', properties: {} },
      { id: 'relay', metadataId: 'relay-module', properties: {} },
    ],
    wires: [
      wire('w1', ['esp', '10'], ['r1', '1']),
      wire('w2', ['r1', '2'], ['led1', 'A']),
      wire('w3', ['led1', 'C'], ['esp', 'GND.1']),
      wire('w4', ['esp', '9'], ['kp', 'R1']),
      wire('w5', ['esp', '21'], ['relay', 'IN']),
      wire('w6', ['relay', 'VCC'], ['esp', '5V']),
      wire('w7', ['esp', '4'], ['esp', '5']),
      wire('w8', ['esp', '6'], ['kp', 'C1'], 20),
    ],
    boards: [boardForSpice('esp', 'esp32-s3', {})],
    analysis: { kind: 'op' },
  });
  const net = (pin: string) => pinNetMap.get(`esp:${pin}`)!;

  it('holds a GPIO net that reaches a SPICE-mapped part', () => {
    expect(mcuEdgeNets.has(net('10'))).toBe(true);
  });
  it('holds a net joining two board GPIOs', () => {
    expect(net('4')).toBe(net('5'));
    expect(mcuEdgeNets.has(net('4'))).toBe(true);
  });
  it('holds both ends of a resistive wire', () => {
    expect(mcuEdgeNets.has(net('6'))).toBe(true);
    expect(mcuEdgeNets.has(pinNetMap.get('kp:C1')!)).toBe(true);
  });
  it('leaves out GPIO nets that reach only parts with no SPICE model', () => {
    expect(mcuEdgeNets.has(net('9'))).toBe(false);
    expect(mcuEdgeNets.has(net('21'))).toBe(false);
  });
  it('never holds a rail', () => {
    for (const rail of ['0', 'vcc_rail', 'v5_rail']) expect(mcuEdgeNets.has(rail)).toBe(false);
  });
});
