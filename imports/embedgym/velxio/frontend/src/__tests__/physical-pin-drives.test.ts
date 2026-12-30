import { afterEach, describe, expect, it, vi } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { clearPhysicalPinDrives, getPhysicalPinDrives, resolvePinVoltage, setPhysicalPinDrive } from '../simulation/PhysicalPinDrives';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';

vi.stubGlobal('requestAnimationFrame', () => 1);
vi.stubGlobal('cancelAnimationFrame', vi.fn());
afterEach(() => clearPhysicalPinDrives('sensor'));

describe('contributor-owned physical drives', () => {
  it('retains Z, combines finite impedances, and preserves independent ownership on release', () => {
    expect(resolvePinVoltage([null])).toBeNull();
    expect(resolvePinVoltage([{ voltage: 0, resistance: 100 }, { voltage: 3.3, resistance: 100 }])).toBeCloseTo(1.65);
    setPhysicalPinDrive('sensor', '4', 'output', null); setPhysicalPinDrive('sensor', '4', 'pull', { voltage: 3.3, resistance: 10000 });
    expect(getPhysicalPinDrives('sensor')).toHaveLength(2);
    expect(resolvePinVoltage(getPhysicalPinDrives('sensor').map(({ drive }) => drive))).toBe(3.3);
    expect(() => setPhysicalPinDrive('sensor', '4', 'output', { voltage: 0, resistance: 0 })).toThrow('positive');
  });
  it('CPU direction, pulls and timer-independent output loading resolve live, with cleanup restoring the remaining source', () => {
    const sim = new AVRSimulator(new PinManager()); sim.loadHex(':00000001FF\n');
    const cpu = (sim as any).cpu;
    sim.setExternalPinDrive(3, 'sensor:open-drain', null); expect(sim.getResolvedPinVoltage(3)).toBeNull();
    cpu.writeData(0x2b, 8); expect(sim.getResolvedPinVoltage(3)).toBe(5);
    sim.setExternalPinDrive(3, 'sensor:open-drain', { voltage: 0, resistance: 500 }); expect(sim.getResolvedPinVoltage(3)).toBeLessThan(0.1);
    sim.setExternalPinDrive(3, 'sensor:pull-down', { voltage: 0, resistance: 10000 });
    sim.setExternalPinDrive(3, 'sensor:open-drain', null); expect(sim.getResolvedPinVoltage(3)).toBeLessThan(1);
    cpu.writeData(0x2a, 8); expect(sim.getResolvedPinVoltage(3)).toBeGreaterThan(4.9);
    sim.setExternalPinDrive(3, 'sensor:open-drain', { voltage: 0, resistance: 500 }); expect(sim.getResolvedPinVoltage(3)).toBeGreaterThan(4);
    sim.removeExternalPinDrive(3, 'sensor:open-drain'); expect(sim.hasExternalPinDrive(3)).toBe(true);
    sim.removeExternalPinDrive(3, 'sensor:pull-down'); expect(sim.hasExternalPinDrive(3)).toBe(false); sim.stop();
  });
  it('stamps finite sources and real pull resistors, preserving a board source name for edge updates', () => {
    setPhysicalPinDrive('sensor', '4', 'output', { voltage: 0, resistance: 500 });
    setPhysicalPinDrive('sensor', 'INT', 'output', null);
    setPhysicalPinDrive('sensor', 'INT', 'pull', { voltage: 3.3, resistance: 10000 });
    const result = buildNetlist({ components: [{ id: 'sensor', metadataId: 'mpr121', properties: {} }],
      boards: [{ id: 'board', vcc: 5, pins: { '22': { type: 'digital', v: 5 }, '2': { type: 'input' } }, groundPinNames: ['GND'] }],
      wires: [
        { start: { componentId: 'sensor', pinName: '4' }, end: { componentId: 'board', pinName: '22' } },
        { start: { componentId: 'sensor', pinName: 'INT' }, end: { componentId: 'board', pinName: '2' } },
        { start: { componentId: 'sensor', pinName: 'GND' }, end: { componentId: 'board', pinName: 'GND' } },
      ], analysis: { kind: 'op' } });
    expect(result.netlist).toContain('V_board_22 board_22_drive 0 DC 5');
    expect(result.netlist).toMatch(/R_board_22_drive board_22_drive n\d+ 25/);
    expect(result.netlist).toMatch(/R_sensor_4_output sensor_4_output_source n\d+ 500/);
    expect(result.netlist).toMatch(/R_sensor_INT_pull sensor_INT_pull_source n\d+ 10000/);
    expect(result.netlist).not.toContain('V_sensor_INT_output');
  });
  it('keeps loaded output PIN readback after sibling and same-value PORT writes, and reports unknown levels explicitly', () => {
    const sim = new AVRSimulator(new PinManager()); sim.loadHex(':00000001FF\n'); const cpu = (sim as any).cpu;
    cpu.writeData(0x2a, 8); cpu.writeData(0x2b, 8);
    sim.setExternalPinDrive(3, 'strong-sink', { voltage: 0, resistance: 5 });
    expect(sim.getResolvedPinState(3)).toMatchObject({ state: 'low', contended: true });
    cpu.writeData(0x2b, 24); expect(cpu.readData(0x29) & 8).toBe(0);
    cpu.writeData(0x2b, 24); expect(cpu.readData(0x29) & 8).toBe(0);
    cpu.writeData(0x2a, 0); cpu.writeData(0x2b, 0); sim.setExternalPinDrive(3, 'strong-sink', { voltage: 2, resistance: 10000 });
    expect(sim.getResolvedPinState(3)).toMatchObject({ voltage: 2, state: 'indeterminate', contended: false });
    sim.setExternalPinDrive(3, 'strong-sink', null); expect(sim.getResolvedPinState(3).state).toBe('floating');
    sim.removeExternalPinDrive(3, 'strong-sink'); sim.stop();
  });

  it('drives a real LED and current-limiting resistor within the documented source envelope', async () => {
    const solver = new NgSpiceNodeAdapter(); await solver.init();
    try {
      const currents: number[] = [];
      for (const voltage of [3.3, 0]) {
        setPhysicalPinDrive('sensor', '4', 'output', { voltage, resistance: voltage === 0 ? 500 : 50 });
        const result = buildNetlist({ components: [{ id: 'sensor', metadataId: 'mpr121', properties: {} },
          { id: 'lamp', metadataId: 'led', properties: { color: 'red' } }, { id: 'limit', metadataId: 'resistor', properties: { value: '330' } }],
          boards: [{ id: 'board', vcc: 5, pins: {}, groundPinNames: ['GND'] }],
          wires: [ ['sensor', '4', 'lamp', 'A'], ['lamp', 'C', 'limit', '1'], ['limit', '2', 'board', 'GND'], ['sensor', 'GND', 'board', 'GND'] ].map(([a, ap, b, bp]) => ({ start: { componentId: a, pinName: ap }, end: { componentId: b, pinName: bp } })), analysis: { kind: 'op' } });
        await solver.loadCircuit(result.netlist);
        const solved = await solver.solve({ kind: 'op' }, { vectorsOfInterest: ['i(v_sensor_4_output)'] });
        currents.push(Math.abs(solved.vectors.get('i(v_sensor_4_output)')!.real[0]));
      }
      expect(currents[0]).toBeGreaterThan(0.001); expect(currents[0]).toBeLessThan(0.010); expect(currents[1]).toBeLessThan(0.000001);
    } finally { solver.dispose(); }
  });

});
