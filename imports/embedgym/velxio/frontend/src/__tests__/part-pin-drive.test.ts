/**
 * Worker → frontend part pin drives: a `part_pin_drive` event from a worker
 * model lands as the part's physical pin drive, which the netlist stamps on
 * the net wired to that part pin.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() { this.readyState = MockWebSocket.CLOSED; this.onclose?.(); }
  receive(payload: object) { this.onmessage?.({ data: JSON.stringify(payload) }); }
}

vi.stubGlobal('WebSocket', MockWebSocket);

import { Esp32Bridge } from '../simulation/Esp32Bridge';
import { clearPhysicalPinDrives, getPhysicalPinDrives } from '../simulation/PhysicalPinDrives';
import { setElectricalResolveHook } from '../simulation/spice/electricalResolveHook';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';

const SENSOR_PIN = 200 + 0x5a;

function connectedBridge(): { bridge: Esp32Bridge; ws: MockWebSocket } {
  const bridge = new Esp32Bridge('part-pin-drive', 'esp32-s3');
  bridge.gradingMode = true;
  bridge.connect();
  const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
  ws.onopen?.();
  return { bridge, ws };
}

const drive = (part_pin: string, value: { voltage: number; resistance: number } | null, t_ns = 1_000_000) =>
  ({ type: 'part_pin_drive', data: { pin: SENSOR_PIN, part_pin, drive: value, t_ns } });

function netlist(): string {
  const wires = [['pad', '4', 'lamp', 'A'], ['lamp', 'C', 'limit', '1'], ['limit', '2', 'board', 'GND'], ['pad', 'GND', 'board', 'GND']]
    .map(([a, ap, b, bp], i) => ({ id: `w${i}`, start: { componentId: a, pinName: ap }, end: { componentId: b, pinName: bp } }));
  return buildNetlist({
    components: [{ id: 'pad', metadataId: 'mpr121', properties: {} },
      { id: 'lamp', metadataId: 'led', properties: { color: 'red' } },
      { id: 'limit', metadataId: 'resistor', properties: { value: '330' } }],
    boards: [{ id: 'board', vcc: 3.3, pins: {}, groundPinNames: ['GND'] }],
    wires, analysis: { kind: 'op' },
  }).netlist;
}

describe('part_pin_drive', () => {
  afterEach(() => {
    clearPhysicalPinDrives('pad');
    setElectricalResolveHook(null);
  });

  it('lands each worker drive on the part pin, stamps virtual time and re-solves only on change', () => {
    const { bridge, ws } = connectedBridge();
    const solves = vi.fn();
    setElectricalResolveHook(solves);
    const release = bridge.drivePartPins(SENSOR_PIN, 'pad');

    ws.receive(drive('4', { voltage: 3.3, resistance: 50 }, 2_500_000));
    expect(bridge.virtualTimeNs).toBe(2_500_000);
    expect(getPhysicalPinDrives('pad')).toEqual([{ pin: '4', owner: 'worker', drive: { voltage: 3.3, resistance: 50 } }]);
    expect(netlist()).toMatch(/R_pad_4_worker pad_4_worker_source n\d+ 50/);
    expect(solves).toHaveBeenCalledTimes(1);

    ws.receive(drive('4', { voltage: 3.3, resistance: 50 }));
    expect(solves).toHaveBeenCalledTimes(1);

    ws.receive(drive('4', null));
    expect(netlist()).not.toContain('R_pad_4_worker');
    expect(solves).toHaveBeenCalledTimes(2);

    ws.receive(drive('5', { voltage: 0, resistance: 500 }));
    release();
    expect(getPhysicalPinDrives('pad').map(({ drive }) => drive)).toEqual([null, null]);
    bridge.disconnect();
  });

  it('fails an event no part takes, and a second taker for one sensor pin', () => {
    const { bridge, ws } = connectedBridge();
    bridge.gradingMode = false;
    expect(() => ws.receive(drive('4', { voltage: 3.3, resistance: 50 }))).toThrow(`sensor pin ${SENSOR_PIN}`);
    const release = bridge.drivePartPins(SENSOR_PIN, 'pad');
    expect(() => bridge.drivePartPins(SENSOR_PIN, 'other')).toThrow('already driven for pad');
    release();
    bridge.disconnect();
  });
});
