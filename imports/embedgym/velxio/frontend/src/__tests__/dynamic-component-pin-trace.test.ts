// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { traceDetailed } from '../components/DynamicComponent';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { syntheticChipPin } from '../simulation/customChips/syntheticPins';

type Endpoint = [string, string];
type Link = [Endpoint, Endpoint];

const targets = [
  { boardKind: 'nrf52840-dk', signal: 'P0.03', supply: 'VDD', ground: 'GND.1', gpio: 3 },
  { boardKind: 'esp32-s3', signal: '14', supply: '3V3', ground: 'GND.1', gpio: 14 },
  { boardKind: 'arduino-mega', signal: '4', supply: '5V', ground: 'GND.1', gpio: 4 },
] as const;

function makeState(boardKind: typeof targets[number]['boardKind'], links: Link[]) {
  return {
    ...useSimulatorStore.getState(),
    boards: [{ id: boardKind, boardKind, x: 0, y: 0 }],
    components: [
      { id: 'probe', metadataId: 'ds18b20', x: 0, y: 0, properties: {} },
      { id: 'pull', metadataId: 'resistor', x: 0, y: 0, properties: {} },
      { id: 'series', metadataId: 'resistor', x: 0, y: 0, properties: {} },
      { id: 'breadboard', metadataId: 'breadboard', x: 0, y: 0, properties: {} },
      { id: 'chip', metadataId: 'custom-chip', x: 0, y: 0, properties: {} },
      { id: 'shifter', metadataId: 'level-shifter', x: 0, y: 0, properties: {} },
    ],
    wires: links.map(([start, end], index) => ({
      id: `wire-${index}`,
      start: { componentId: start[0], pinName: start[1], x: 0, y: 0 },
      end: { componentId: end[0], pinName: end[1], x: 0, y: 0 },
      color: '#00aa00',
      waypoints: [],
    })),
  };
}

describe.each(targets)('component pin trace on $boardKind', (target) => {
  it.each(['supply', 'ground'] as const)('prefers GPIO over a %s pull resistor in both wire orders', (rail) => {
    const links: Link[] = [
      [['probe', 'data'], ['pull', '1']],
      [['pull', '2'], [target.boardKind, target[rail]]],
      [['probe', 'data'], [target.boardKind, target.signal]],
    ];
    for (const order of [links, [...links].reverse()]) {
      expect(traceDetailed(makeState(target.boardKind, order), 'probe', 'data', 0))
        .toEqual({ arduinoPin: target.gpio, crossedActiveDevice: false });
    }
  });

  it('crosses a level shifter only within one channel', () => {
    const through = makeState(target.boardKind, [
      [['probe', 'data'], ['shifter', 'HV1']],
      [['shifter', 'LV1'], [target.boardKind, target.signal]],
      [['shifter', 'HV'], [target.boardKind, target.supply]],
    ]);
    expect(traceDetailed(through, 'probe', 'data', 0)).toEqual({ arduinoPin: target.gpio, crossedActiveDevice: true });
    const otherChannel = makeState(target.boardKind, [
      [['probe', 'data'], ['shifter', 'HV2']],
      [['shifter', 'LV1'], [target.boardKind, target.signal]],
    ]);
    expect(traceDetailed(otherChannel, 'probe', 'data', 0).arduinoPin).toBeNull();
    const supplyPin = makeState(target.boardKind, [
      [['probe', 'data'], ['shifter', 'HV']],
      [['shifter', 'LV1'], [target.boardKind, target.signal]],
    ]);
    expect(traceDetailed(supplyPin, 'probe', 'data', 0).arduinoPin).toBeNull();
  });

  it('finds a GPIO through a series resistor after a rail branch', () => {
    const state = makeState(target.boardKind, [
      [['probe', 'data'], ['pull', '1']],
      [['pull', '2'], [target.boardKind, target.supply]],
      [['probe', 'data'], ['series', '1']],
      [['series', '2'], [target.boardKind, target.signal]],
    ]);
    expect(traceDetailed(state, 'probe', 'data', 0).arduinoPin).toBe(target.gpio);
  });

  it('finds the GPIO after a rail on another breadboard hole', () => {
    const state = makeState(target.boardKind, [
      [['probe', 'data'], ['breadboard', '10t.a']],
      [['breadboard', '10t.b'], [target.boardKind, target.supply]],
      [['breadboard', '10t.c'], [target.boardKind, target.signal]],
    ]);
    expect(traceDetailed(state, 'probe', 'data', 0).arduinoPin).toBe(target.gpio);
  });

  it('preserves a rail-only result before a custom-chip neighbour', () => {
    const state = makeState(target.boardKind, [
      [['probe', 'data'], ['chip', 'OUT']],
      [['probe', 'data'], ['pull', '1']],
      [['pull', '2'], [target.boardKind, target.supply]],
    ]);
    expect(traceDetailed(state, 'probe', 'data', 0).arduinoPin).toBe(-1);
  });

  it('prefers a GPIO over a custom-chip neighbour', () => {
    const state = makeState(target.boardKind, [
      [['probe', 'data'], ['chip', 'OUT']],
      [['probe', 'data'], [target.boardKind, target.signal]],
    ]);
    expect(traceDetailed(state, 'probe', 'data', 0).arduinoPin).toBe(target.gpio);
  });

  it('retains the custom-chip fallback when no board pin is connected', () => {
    const state = makeState(target.boardKind, [[['probe', 'data'], ['chip', 'OUT']]]);
    expect(traceDetailed(state, 'probe', 'data', 0).arduinoPin).toBe(syntheticChipPin('chip', 'OUT'));
  });

  it('leaves an unwired pin unresolved', () => {
    expect(traceDetailed(makeState(target.boardKind, []), 'probe', 'data', 0).arduinoPin).toBeNull();
  });

  it('preserves the depth bound and active-device flag', () => {
    const state = makeState(target.boardKind, [[['probe', 'data'], [target.boardKind, target.signal]]]);
    expect(traceDetailed(state, 'probe', 'data', 0, true))
      .toEqual({ arduinoPin: target.gpio, crossedActiveDevice: true });
    expect(traceDetailed(state, 'probe', 'data', 7, true))
      .toEqual({ arduinoPin: null, crossedActiveDevice: true });
  });
});
