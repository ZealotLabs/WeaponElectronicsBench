/**
 * A backend-simulated board reports gpio_change only for the pins the browser
 * reads: PinManager tells who listens, Esp32Bridge sends the union of its
 * readers (start_* watched_pins, then esp32_watch_pins), and the solver
 * listens only on pins whose net it models.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

class MockWebSocket {
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  send(data: string) { this.sent.push(data); }
  close() { this.readyState = MockWebSocket.CLOSED; this.onclose?.(); }
  open() { this.readyState = MockWebSocket.OPEN; this.onopen?.(); }
  frames(): Array<{ type: string; data?: Record<string, unknown> }> {
    return this.sent.map((s) => JSON.parse(s));
  }
}

vi.stubGlobal('WebSocket', MockWebSocket);

import { PinManager } from '../simulation/PinManager';
import { Esp32Bridge } from '../simulation/Esp32Bridge';
import { useSimulatorStore, getBoardPinManager } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { connectMcuEdgesToService } from '../simulation/spice/connectMcuEdgesToService';
import type { CircuitSimulationService } from '../simulation/spice/CircuitSimulationService';

describe('PinManager listened pins', () => {
  it('reports a pin when it gains its first listener and loses its last', () => {
    const pm = new PinManager();
    const changes = vi.fn();
    pm.onListenedPinsChange(changes);

    const offA = pm.onPinChange(9, () => {});
    const offB = pm.onPinChange(9, () => {});
    expect(pm.listenedPins()).toEqual([9]);
    expect(changes).toHaveBeenCalledTimes(1);

    offA();
    expect(pm.listenedPins()).toEqual([9]);
    expect(changes).toHaveBeenCalledTimes(1);
    offB();
    expect(pm.listenedPins()).toEqual([]);
    expect(changes).toHaveBeenCalledTimes(2);
    offB();
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('an unsubscribe from before clearAllListeners leaves later listeners alone', () => {
    const pm = new PinManager();
    const stale = pm.onPinChange(9, () => {});
    pm.clearAllListeners();
    expect(pm.listenedPins()).toEqual([]);
    pm.onPinChange(9, () => {});
    stale();
    expect(pm.listenedPins()).toEqual([9]);
  });
});

describe('Esp32Bridge watched pins', () => {
  let bridge: Esp32Bridge;
  afterEach(() => bridge.disconnect());

  function connect(): MockWebSocket {
    bridge.connect();
    const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
    ws.open();
    return ws;
  }

  it('start_esp32 carries the union of the readers, ascending', () => {
    bridge = new Esp32Bridge('watch-test', 'esp32-s3');
    bridge.setPinReader('pinManager', [21, 4]);
    bridge.setPinReader('oscilloscope', [4, 10]);
    const ws = connect();
    const start = ws.frames().find((f) => f.type === 'start_esp32');
    expect(start?.data?.watched_pins).toEqual([4, 10, 21]);
  });

  it('start_nrf52 carries the watched pins too', () => {
    bridge = new Esp32Bridge('watch-test', 'nrf52840-dk');
    bridge.setPinReader('pinManager', [47]);
    const ws = connect();
    const start = ws.frames().find((f) => f.type === 'start_nrf52');
    expect(start?.data?.watched_pins).toEqual([47]);
  });

  it('sends esp32_watch_pins only when the union changes', () => {
    bridge = new Esp32Bridge('watch-test', 'esp32-s3');
    const ws = connect();
    const watchFrames = () => ws.frames().filter((f) => f.type === 'esp32_watch_pins');

    bridge.setPinReader('pinManager', [21]);
    bridge.setPinReader('interconnect', [21]);
    bridge.setPinReader('pinManager', [21]);
    expect(watchFrames().map((f) => f.data)).toEqual([{ pins: [21] }]);

    bridge.setPinReader('pinManager', []);
    expect(watchFrames()).toHaveLength(1);
    bridge.setPinReader('interconnect', []);
    expect(watchFrames().map((f) => f.data)).toEqual([{ pins: [21] }, { pins: [] }]);
  });
});

describe('connectMcuEdgesToService', () => {
  it('listens only on pins whose net is in mcuEdgeNets, and keeps them across a rebuild', () => {
    const id = useSimulatorStore.getState().addBoard('arduino-uno', 0, 0);
    const pm = getBoardPinManager(id)!;
    const others = pm.listenedPins();
    const pinNetMap = () => new Map([[`${id}:7`, 'n_led'], [`${id}:8`, 'n_keypad']]);
    useElectricalStore.setState({ pinNetMap: pinNetMap(), mcuEdgeNets: new Set(['n_led']) });
    const service = { handleMcuEdge: vi.fn(), tick: vi.fn(), idle: vi.fn() };
    const edges = connectMcuEdgesToService(service as unknown as CircuitSimulationService);
    expect(pm.listenedPins().sort()).toEqual([...others, 7].sort());

    const changes = vi.fn();
    const off = pm.onListenedPinsChange(changes);
    useElectricalStore.setState({ pinNetMap: pinNetMap(), mcuEdgeNets: new Set(['n_led']) });
    expect(changes).not.toHaveBeenCalled();
    useElectricalStore.setState({ pinNetMap: pinNetMap(), mcuEdgeNets: new Set(['n_led', 'n_keypad']) });
    expect(pm.listenedPins()).toContain(8);

    off();
    edges.unsubscribe();
    expect(pm.listenedPins().sort()).toEqual([...others].sort());
    useElectricalStore.getState().reset();
    useSimulatorStore.getState().removeBoard(id);
  });

  it('routes a pin wired under two names to both, and drops a name that leaves', () => {
    const id = useSimulatorStore.getState().addBoard('raspberry-pi-pico', 0, 0);
    const pm = getBoardPinManager(id)!;
    const others = pm.listenedPins();
    useElectricalStore.setState({
      pinNetMap: new Map([[`${id}:GP5`, 'n_a'], [`${id}:5`, 'n_b']]),
      mcuEdgeNets: new Set(['n_a', 'n_b']),
    });
    const service = { handleMcuEdge: vi.fn(), tick: vi.fn(), idle: vi.fn() };
    const edges = connectMcuEdgesToService(service as unknown as CircuitSimulationService);
    pm.triggerPinChange(5, true, 'mcu');
    expect(service.handleMcuEdge.mock.calls.map((c) => c[1]).sort()).toEqual(['5', 'GP5']);

    const changes = vi.fn();
    const off = pm.onListenedPinsChange(changes);
    useElectricalStore.setState({ pinNetMap: new Map([[`${id}:5`, 'n_b']]), mcuEdgeNets: new Set(['n_b']) });
    expect(changes).not.toHaveBeenCalled();
    service.handleMcuEdge.mockClear();
    pm.triggerPinChange(5, false, 'mcu');
    expect(service.handleMcuEdge.mock.calls.map((c) => c[1])).toEqual(['5']);
    expect(pm.listenedPins().sort()).toEqual([...others, 5].sort());

    off();
    edges.unsubscribe();
    useElectricalStore.getState().reset();
    useSimulatorStore.getState().removeBoard(id);
  });

  it.each([
    ['esp32-s3', '10', 10],
    ['arduino-mega', 'A0', 54],
    ['nrf52840-dk', 'P1.05', 37],
  ] as const)('maps %s pin %s to PinManager pin %i', (boardKind, pinName, pin) => {
    const id = useSimulatorStore.getState().addBoard(boardKind, 0, 0);
    const pm = getBoardPinManager(id)!;
    const others = pm.listenedPins();
    useElectricalStore.setState({ pinNetMap: new Map([[`${id}:${pinName}`, 'n_led']]), mcuEdgeNets: new Set(['n_led']) });
    const service = { handleMcuEdge: vi.fn(), tick: vi.fn(), idle: vi.fn() };
    const edges = connectMcuEdgesToService(service as unknown as CircuitSimulationService);
    expect(pm.listenedPins().sort()).toEqual([...others, pin].sort());

    edges.unsubscribe();
    useElectricalStore.getState().reset();
    useSimulatorStore.getState().removeBoard(id);
  });
});
