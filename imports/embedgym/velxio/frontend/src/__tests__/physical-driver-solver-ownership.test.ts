import { afterEach, expect, it, vi } from 'vitest';
import { connectDigitalInputsToMcu } from '../simulation/spice/connectDigitalInputsToMcu';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';

const native = vi.hoisted(() => ({ owned: false, worker: false, level: false, writes: 0 }));
vi.mock('../store/useSimulatorStore', async (original) => ({
  ...await original<typeof import('../store/useSimulatorStore')>(),
  getBoardSimulator: () => ({ spiceDrivenInputs: true, hasExternalPinDrive: () => native.owned,
    modelDrivesInput: () => native.worker,
    setPinState: (_pin: number, high: boolean) => { native.level = high; native.writes++; } }),
  getBoardPinManager: () => ({ getOutputPins: () => new Set<number>() }),
}));
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); useSimulatorStore.setState({ boards: [] }); });

it('restores the solved level when a native owner comes and goes between coalesced solves', () => {
  useSimulatorStore.setState({ boards: [{ id: 'board', boardKind: 'arduino-mega' }] as any });
  useElectricalStore.setState({ pinNetMap: new Map([['board:2', 'signal']]), sourcedNets: new Set(['signal']), nodeVoltages: { signal: 3.3 } });
  cleanup = connectDigitalInputsToMcu(); expect(native.level).toBe(true);
  native.owned = true; native.level = false;
  native.owned = false;
  useElectricalStore.setState({ nodeVoltages: { signal: 3.3 } }); expect(native.level).toBe(true);
  native.owned = true; native.level = false;
  useElectricalStore.setState({ nodeVoltages: { signal: 3.3 } }); expect(native.level).toBe(false);
  native.owned = false;
  useElectricalStore.setState({ nodeVoltages: { signal: 3.3 } }); expect(native.level).toBe(true);
});

it('never writes an input a worker model drives, even on a sourced net', () => {
  useSimulatorStore.setState({ boards: [{ id: 'board', boardKind: 'esp32-s3' }] as any });
  useElectricalStore.setState({ pinNetMap: new Map([['board:5', 'electrode']]), sourcedNets: new Set(['electrode']), nodeVoltages: { electrode: 0 } });
  native.worker = true; native.writes = 0;
  cleanup = connectDigitalInputsToMcu();
  useElectricalStore.setState({ nodeVoltages: { electrode: 3.3 } });
  expect(native.writes).toBe(0);
  native.worker = false;
});
