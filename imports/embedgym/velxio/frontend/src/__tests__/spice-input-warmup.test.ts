// @vitest-environment jsdom
/**
 * Regression tests for the SPICE input-pin warm-up.
 *
 * Background: on boards that declare `spiceDrivenInputs` (every AVR) the parts
 * no longer seed input pins — the electrical solver is the only source of an
 * input pin's level. Two bugs made sim time 0 untrustworthy:
 *
 *   1. `startSimulation()` kicked the first solve without exposing it, so the
 *      CPU booted against un-published voltages.
 *   2. `connectDigitalInputsToMcu` cleared its level cache when `boards`
 *      changed (a fresh sim whose inputs default LOW) but never re-injected,
 *      so the freshly created sim kept reading LOW until some later solve.
 *
 * Together those made a pull-up button read as *pressed* for the first few
 * hundred ms — a phantom press for any sketch reading a button in `setup()`.
 *
 * The three properties below are the ones a careless fix breaks: settling must
 * hold at exactly t=0 (not merely "sooner"), solving must stay live afterwards
 * (not a one-shot), and the analog path must keep reading sensors the solver
 * has no model for.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { useSimulatorStore, getBoardSimulator } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { startSimulation } from '../simulation/spice/start';
import {
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import type { Wire } from '../types/wire';

const BOARD_ID = 'arduino-uno';
const SIGNAL_PIN = '2';
const GPIO = 2;

function wire(id: string, a: [string, string], b: [string, string]): Wire {
  return {
    id,
    start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
    end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
    color: '#000',
    waypoints: [],
  } as unknown as Wire;
}

/**
 * Button on `SIGNAL_PIN` with a 10k pull resistor.
 *   'pull-up'   → switch to GND, resistor to 5V  (idle HIGH, pressed LOW)
 *   'pull-down' → switch to 5V,  resistor to GND (idle LOW,  pressed HIGH)
 */
function loadButtonCircuit(polarity: 'pull-up' | 'pull-down') {
  const switchRail = polarity === 'pull-up' ? 'GND' : '5V';
  const resistorRail = polarity === 'pull-up' ? '5V' : 'GND';
  useSimulatorStore.getState().loadProjectState({
    boards: useSimulatorStore.getState().boards,
    components: [
      { id: 'BTN', metadataId: 'pushbutton', x: 100, y: 100, properties: {} },
      { id: 'R1', metadataId: 'resistor-10k', x: 200, y: 100, properties: {} },
    ],
    wires: [
      wire('w-pin-btn', [BOARD_ID, SIGNAL_PIN], ['BTN', '1.l']),
      wire('w-btn-rail', ['BTN', '2.l'], [BOARD_ID, switchRail]),
      wire('w-pin-r', [BOARD_ID, SIGNAL_PIN], ['R1', '1']),
      wire('w-r-rail', ['R1', '2'], [BOARD_ID, resistorRail]),
    ],
    fileGroups: {},
    activeBoardId: BOARD_ID,
  } as Parameters<ReturnType<typeof useSimulatorStore.getState>['loadProjectState']>[0]);
}

/**
 * The AVR builds its ports + ADC inside `loadHex`, so a board that never
 * loaded a program has no peripherals to inject into. Two `nop`s are enough
 * to construct them; these tests never execute the program.
 */
const NOP_HEX = ':020000000000FE\n:00000001FF\n';

function bootBoard() {
  useSimulatorStore.getState().setCompiledHex(NOP_HEX);
  useSimulatorStore.getState().startSimulation();
}

/**
 * Read the level the connector pushed into the MCU, straight out of PIND —
 * the register `digitalRead()` reads. Deliberately NOT `port.pinState()`,
 * which reports pin *configuration* (2 = floating input on a fresh AVR) and
 * would pass or fail for reasons unrelated to the solved voltage.
 */
const PIND = 0x29;

function pinLevel(): boolean {
  const sim = getBoardSimulator(BOARD_ID) as unknown as { cpu: { data: Uint8Array } };
  return ((sim.cpu.data[PIND] >> GPIO) & 1) === 1;
}

let dispose: (() => void) | null = null;

beforeEach(() => {
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
});

afterEach(() => {
  dispose?.();
  dispose = null;
  __resetMixedModeScheduler();
});

describe('SPICE-driven input pins are settled before the CPU runs', () => {
  it(
    'a pull-up button reads HIGH at t=0, with no simulated time advanced',
    { timeout: 60_000 },
    async () => {
      loadButtonCircuit('pull-up');
      const handle = startSimulation();
      dispose = handle;
      await handle.settled;
      bootBoard();

      // Strictly at zero: no frame loop, no timer, nothing awaited but the
      // solve itself. A fix that merely shortens the warm-up fails here.
      expect(pinLevel()).toBe(true);
    },
  );

  it(
    'the mirror pull-down button reads LOW at t=0',
    { timeout: 60_000 },
    async () => {
      loadButtonCircuit('pull-down');
      const handle = startSimulation();
      dispose = handle;
      await handle.settled;
      bootBoard();

      expect(pinLevel()).toBe(false);
    },
  );
});

describe('solving stays live after startup', () => {
  it(
    'two press/release cycles both propagate — not a one-shot solve',
    { timeout: 60_000 },
    async () => {
      loadButtonCircuit('pull-up');
      const handle = startSimulation();
      dispose = handle;
      await handle.settled;
      bootBoard();
      expect(pinLevel()).toBe(true);

      // Press = short the switch's two legs together. Driving it through the
      // store (rather than poking the connector) is what proves a canvas-level
      // change still reaches the MCU after the initial solve.
      const press = async () => {
        useSimulatorStore.getState().updateComponent('BTN', { properties: { pressed: true } });
        await settle();
      };
      const release = async () => {
        useSimulatorStore.getState().updateComponent('BTN', { properties: { pressed: false } });
        await settle();
      };

      for (let cycle = 0; cycle < 2; cycle++) {
        await press();
        expect(pinLevel(), `press #${cycle + 1}`).toBe(false);
        await release();
        expect(pinLevel(), `release #${cycle + 1}`).toBe(true);
      }
    },
  );
});

describe('analog inputs the solver has no model for keep their part-written voltage', () => {
  it(
    'a TMP36 net that solves to 0 V does not clobber the ADC channel',
    { timeout: 60_000 },
    async () => {
      useSimulatorStore.getState().loadProjectState({
        boards: useSimulatorStore.getState().boards,
        components: [{ id: 'T1', metadataId: 'tmp36', x: 100, y: 100, properties: {} }],
        wires: [
          wire('w-a0', [BOARD_ID, 'A0'], ['T1', 'VOUT']),
          wire('w-vcc', ['T1', 'VCC'], [BOARD_ID, '5V']),
          wire('w-gnd', ['T1', 'GND'], [BOARD_ID, 'GND']),
        ],
        fileGroups: {},
        activeBoardId: BOARD_ID,
      } as Parameters<ReturnType<typeof useSimulatorStore.getState>['loadProjectState']>[0]);

      const handle = startSimulation();
      dispose = handle;
      await handle.settled;
      bootBoard();

      const sim = getBoardSimulator(BOARD_ID) as unknown as {
        getADC?: () => { channelValues: Array<number | undefined> } | null;
      };
      const adc = sim.getADC?.();
      expect(adc).toBeTruthy();

      // Stand in for the part: on a real canvas the tmp36 part writes 25 °C →
      // 0.75 V here via setAdcVoltage. (The parts layer only runs for mounted
      // canvas components, which this node-level test has none of.)
      adc!.channelValues[0] = 0.75;

      // tmp36 has no entry in componentToSpice, so its net solves to 0 V and
      // is absent from sourcedNets. Re-solving must therefore leave the
      // part's voltage alone — injecting the solver's 0 V would turn every
      // reading into the sensor's floor of -50 °C.
      expect(useElectricalStore.getState().sourcedNets.has('n0')).toBe(false);
      useSimulatorStore.getState().updateComponent('T1', { properties: { nudge: 1 } });
      await settle();

      expect(adc!.channelValues[0]).toBe(0.75);
    },
  );
});

/**
 * Wait for the store change we just made to reach a published solve. Keyed on
 * the `nodeVoltages` object identity rather than its contents, since a
 * re-solve of an unchanged circuit yields equal-but-not-identical voltages.
 */
async function settle(): Promise<void> {
  const before = useElectricalStore.getState().nodeVoltages;
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 10));
    if (useElectricalStore.getState().nodeVoltages !== before) return;
  }
  throw new Error('no solve published within 2 s of the store change');
}
