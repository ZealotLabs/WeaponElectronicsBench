// @vitest-environment jsdom
/**
 * MCU pin edges reach the SPICE solve at their simulated CPU cycle.
 *
 * GPIO 7 supplies a 10k/10k divider whose midpoint feeds A0. The firmware
 * switches the supply on and off every ~20 ms and converts A0 right after
 * each edge, with no time for a wall-clock delivery to land. Every
 * conversion must see the supply level the firmware just wrote: on gives
 * half the supply, off gives 0 V.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { useSimulatorStore, getBoardSimulator } from '../store/useSimulatorStore';
import { startSimulation } from '../simulation/spice/start';
import {
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { assemble, LDI, OUT, STS, LDS, SBRC, RJMP, toIntelHex } from './helpers/avrTestHarness';
import type { Wire } from '../types/wire';

vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
  setTimeout(() => cb(performance.now()), 16) as unknown as number,
);
vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

const BOARD_ID = 'arduino-uno';
const CYCLES_PER_MS = 16_000;
const DDRD = 0x0a;
const PORTD = 0x0b;
const ADMUX = 0x7c;
const ADCSRA = 0x7a;
const ADCH = 0x79;
const SAMPLES_ADDR = 0x0100;
const PERIODS = 4;

const ST_X_INC = (rr: number) => 0x920d | (rr << 4);
const DEC = (rd: number) => 0x940a | (rd << 4);
const SBIW_R24_1 = 0x9701;
const BRNE = (k: number) => 0xf401 | ((k & 0x7f) << 3);

/** Convert ADC channel 0 and append ADCH to the buffer at X. */
const convertAndStore = [
  LDI(17, 0xc7),
  STS(ADCSRA, 17),
  LDS(17, ADCSRA),
  SBRC(17, 6),
  RJMP(-4),
  LDS(18, ADCH),
  ST_X_INC(18),
];

/** Busy-wait 10 ms: 40000 iterations of SBIW + BRNE, 4 cycles each. */
const delay10ms = [LDI(24, 40000 & 0xff), LDI(25, 40000 >> 8), SBIW_R24_1, BRNE(-2)];

function supplyToggleProgram(): Uint16Array {
  const period = [
    LDI(16, 0x80),
    OUT(PORTD, 16),
    ...convertAndStore,
    ...delay10ms,
    ...delay10ms,
    LDI(16, 0x00),
    OUT(PORTD, 16),
    ...convertAndStore,
    ...delay10ms,
    ...delay10ms,
    DEC(19),
  ];
  const periodWords = assemble(period).length;
  return assemble([
    LDI(16, 0x80),
    OUT(DDRD, 16),
    LDI(16, 0x60),
    STS(ADMUX, 16), // AVCC reference, ADLAR, channel 0
    LDI(16, 0x87),
    STS(ADCSRA, 16), // enable, prescaler /128
    LDI(26, SAMPLES_ADDR & 0xff),
    LDI(27, SAMPLES_ADDR >> 8),
    LDI(19, PERIODS),
    ...period,
    BRNE(-(periodWords + 1)),
    RJMP(-1),
  ]);
}

function wire(id: string, a: [string, string], b: [string, string]): Wire {
  return {
    id,
    start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
    end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
    color: '#000',
    waypoints: [],
  } as unknown as Wire;
}

let dispose: (() => void) | null = null;

beforeEach(() => {
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
});

afterEach(() => {
  dispose?.();
  dispose = null;
  useSimulatorStore.getState().stopSimulation();
  __resetMixedModeScheduler();
});

describe('MCU edges reach the solve at their CPU cycle', () => {
  it(
    'an ADC conversion right after each GPIO supply edge reads the new supply level',
    { timeout: 60_000 },
    async () => {
      useSimulatorStore.getState().loadProjectState({
        boards: useSimulatorStore.getState().boards,
        components: [
          { id: 'R1', metadataId: 'resistor-10k', x: 100, y: 100, properties: {} },
          { id: 'R2', metadataId: 'resistor-10k', x: 200, y: 100, properties: {} },
        ],
        wires: [
          wire('w-supply', [BOARD_ID, '7'], ['R1', '1']),
          wire('w-mid-r1', ['R1', '2'], [BOARD_ID, 'A0']),
          wire('w-mid-r2', ['R2', '1'], [BOARD_ID, 'A0']),
          wire('w-gnd', ['R2', '2'], [BOARD_ID, 'GND']),
        ],
        fileGroups: {},
        activeBoardId: BOARD_ID,
      } as Parameters<ReturnType<typeof useSimulatorStore.getState>['loadProjectState']>[0]);

      const handle = startSimulation();
      dispose = handle;
      await handle.settled;
      useSimulatorStore.getState().setCompiledHex(toIntelHex(supplyToggleProgram()));
      useSimulatorStore.getState().startSimulation();
      const sim = getBoardSimulator(BOARD_ID) as AVRSimulator;
      await sim.runToCycle(180 * CYCLES_PER_MS);

      const data = (sim as unknown as { cpu: { data: Uint8Array } }).cpu.data;
      const samples = Array.from(data.slice(SAMPLES_ADDR, SAMPLES_ADDR + 2 * PERIODS));
      // Half of 5 V is ADC 512, so ADCH (ADLAR) reads 128.
      expect(samples).toEqual([128, 0, 128, 0, 128, 0, 128, 0]);
    },
  );
});
