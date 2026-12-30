// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { collectPinStates } from '../simulation/spice/collectPinStates';
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { connectDigitalInputsToMcu, mcuPinNets } from '../simulation/spice/connectDigitalInputsToMcu';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';

const native = vi.hoisted(() => ({ sim: null as any, pm: null as any }));
vi.mock('../store/useSimulatorStore', async (original) => ({
  ...await original<typeof import('../store/useSimulatorStore')>(),
  getBoardSimulator: () => native.sim,
  getBoardPinManager: () => native.pm,
}));
vi.stubGlobal('requestAnimationFrame', () => 1);
vi.stubGlobal('cancelAnimationFrame', vi.fn());
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const remove of cleanup.splice(0)) remove();
  useSimulatorStore.setState({ boards: [], components: [], wires: [] });
  useElectricalStore.getState().reset();
});

function boot() {
  native.pm = new PinManager();
  native.sim = new AVRSimulator(native.pm, 'mega');
  native.sim.loadHex(':00000001FF\n');
  useSimulatorStore.setState({ boards: [{ id: 'board', boardKind: 'arduino-mega' }] as any });
  return native.sim as AVRSimulator;
}

it('collects real Mega A2/A15 internal pulls without changing Uno aliases', () => {
  const sim = boot();
  const cpu = (sim as any).cpu;
  cpu.writeData(0x31, 4); cpu.writeData(0x108, 128);
  const wires = ['A0', 'A2', 'A15'].map((pinName) => ({ start: { componentId: 'board', pinName }, end: { componentId: 'sensor', pinName: 'OUT' } }));
  expect(sim.getPinMode(56)).toBe('input-pullup');
  expect(sim.getPinMode(69)).toBe('input-pullup');
  expect(collectPinStates('board', 'arduino-mega', wires)).toEqual({ A2: { type: 'input', pull: 1 }, A15: { type: 'input', pull: 1 } });
  native.pm.setPinPull(16, 1);
  expect(collectPinStates('board', 'arduino-uno', wires)).toEqual({ A2: { type: 'input', pull: 1 } });
});

it('injects all sixteen ADC channels through canonical Mega pad IDs and preserves native digital owners', () => {
  const sim = boot();
  const pinNetMap = new Map(Array.from({ length: 16 }, (_, i) => [`board:A${i}`, `n${i}`]));
  const nodeVoltages = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`n${i}`, (i + 1) * 0.25]));
  useElectricalStore.setState({ pinNetMap, nodeVoltages, sourcedNets: new Set(Object.values(Object.fromEntries(pinNetMap))) });
  cleanup.push(connectAnalogInputsToMcu());
  expect(Array.from(sim.getADC()!.channelValues)).toEqual(Array.from({ length: 16 }, (_, i) => (i + 1) * 0.25));
  expect(mcuPinNets(native.pm).get(54)).toBe('n0');
  expect(mcuPinNets(native.pm).get(69)).toBe('n15');
  sim.setExternalPinDrive(56, 'sensor', { voltage: 3.3, resistance: 100 });
  cleanup.push(() => sim.removeExternalPinDrive(56, 'sensor'));
  cleanup.push(connectDigitalInputsToMcu());
  useElectricalStore.setState({ nodeVoltages: { ...nodeVoltages, n2: 0, n15: 4.5 } });
  expect(sim.getResolvedPinVoltage(56)).toBeCloseTo(3.3, 9);
  expect(((sim as any).cpu.readData(0x106) & 128) !== 0).toBe(true);
});
