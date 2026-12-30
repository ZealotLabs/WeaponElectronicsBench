/**
 * Esp32Bridge grading (testbench) API: gradingMode flag in the start_esp32
 * payload, runTo/run_stopped and sync/sync_done round-trips, stamped serial
 * dispatch, and the non-grading path staying untouched.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
  receive(payload: object) { this.onmessage?.({ data: JSON.stringify(payload) }); }
  frames(): Array<{ type: string; data?: Record<string, unknown> }> {
    return this.sent.map((s) => JSON.parse(s));
  }
}

vi.stubGlobal('WebSocket', MockWebSocket);

import { Esp32Bridge } from '../simulation/Esp32Bridge';
import { FirmwareRejected } from '../simulation/FirmwareRejected';

function connectedBridge(grading: boolean): { bridge: Esp32Bridge; ws: MockWebSocket } {
  const bridge = new Esp32Bridge('grading-test', 'esp32-s3');
  bridge.gradingMode = grading;
  bridge.connect();
  const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
  ws.open();
  return { bridge, ws };
}

describe('Esp32Bridge grading API', () => {
  let bridge: Esp32Bridge;
  let ws: MockWebSocket;

  beforeEach(() => {
    ({ bridge, ws } = connectedBridge(true));
  });
  afterEach(() => {
    bridge.disconnect();
  });

  it('start_esp32 carries grading: true', () => {
    const start = ws.frames().find((f) => f.type === 'start_esp32');
    expect(start?.data?.grading).toBe(true);
  });

  it('runTo sends esp32_run_to and resolves on run_stopped with t_ns', async () => {
    const p = bridge.runTo(500_000_000);
    const frame = ws.frames().find((f) => f.type === 'esp32_run_to');
    expect(frame?.data).toEqual({ t_ns: 500_000_000 });
    ws.receive({ type: 'run_stopped', data: { t_ns: 500_000_000 } });
    await expect(p).resolves.toBe(500_000_000);
  });

  it('rejects a second runTo while one is in flight', async () => {
    const first = bridge.runTo(100);
    await expect(bridge.runTo(200)).rejects.toThrow(/in flight/);
    ws.receive({ type: 'run_stopped', data: { t_ns: 100 } });
    await first;
  });

  it('sync resolves on the matching sync_done id only', async () => {
    const a = bridge.sync();
    const b = bridge.sync();
    const ids = ws.frames().filter((f) => f.type === 'esp32_sync').map((f) => f.data?.id);
    expect(ids).toEqual([1, 2]);
    let aDone = false;
    void a.then(() => { aDone = true; });
    ws.receive({ type: 'sync_done', data: { id: 2 } });
    await b;
    expect(aDone).toBe(false);
    ws.receive({ type: 'sync_done', data: { id: 1 } });
    await a;
  });

  it('dispatches uart_tx_t to onSerialByteStamped', () => {
    const seen: Array<[number, number, number]> = [];
    bridge.onSerialByteStamped = (byte, uart, tNs) => seen.push([byte, uart, tNs]);
    ws.receive({ type: 'uart_tx_t', data: { uart: 0, byte: 65, t_ns: 123456 } });
    ws.receive({ type: 'uart_tx_t', data: { byte: 66, t_ns: 123999 } });
    expect(seen).toEqual([[65, 0, 123456], [66, 0, 123999]]);
  });

  it('disconnect rejects an in-flight runTo', async () => {
    const p = bridge.runTo(1_000);
    bridge.disconnect();
    await expect(p).rejects.toThrow(/disconnected/);
  });

  it('a worker error rejects every waiter with its message, and later requests too', async () => {
    const run = bridge.runTo(1_000);
    const barrier = bridge.sync();
    ws.receive({ type: 'error', data: { message: 'ValueError: RTC: boom' } });
    ws.receive({ type: 'system', data: { event: 'crash', reason: 'worker_exit', code: 1 } });
    await expect(run).rejects.toThrow(/ValueError: RTC: boom/);
    await expect(barrier).rejects.toThrow(/ValueError: RTC: boom/);
    await expect(bridge.runTo(2_000)).rejects.toThrow(/ValueError: RTC: boom/);
    await expect(bridge.sync()).rejects.toThrow(/ValueError: RTC: boom/);
    await expect(run).rejects.not.toBeInstanceOf(FirmwareRejected);
  });

  it('a worker error flagged rejected fails as a firmware rejection', async () => {
    const run = bridge.runTo(1_000);
    ws.receive({ type: 'error', data: { message: 'ltr390: MEAS_RATE 0x60 sets a reserved resolution code or bit', rejected: true } });
    await expect(run).rejects.toBeInstanceOf(FirmwareRejected);
    await expect(run).rejects.toThrow(
      "simulated hardware rejected the firmware's operation: ltr390: MEAS_RATE 0x60 sets a reserved resolution code or bit",
    );
  });

  it('a part refusing an operation on a worker event rejects every waiter, and later requests too, without a rethrow', async () => {
    bridge.onPinChange = () => { throw new Error('HD44780: R/W high is not supported'); };
    const run = bridge.runTo(1_000);
    const barrier = bridge.sync();
    expect(() => ws.receive({ type: 'gpio_change', data: { pin: 4, state: 1, t_ns: 500 } })).not.toThrow();
    const reason = /simulated hardware rejected the firmware's operation: HD44780: R\/W high is not supported/;
    await expect(run).rejects.toBeInstanceOf(FirmwareRejected);
    await expect(run).rejects.toThrow(reason);
    await expect(barrier).rejects.toThrow(reason);
    await expect(bridge.runTo(2_000)).rejects.toThrow(reason);
    await expect(bridge.sync()).rejects.toThrow(reason);
  });

  it('a part failing with a TypeError is reported as a part bug, not a rejection', async () => {
    bridge.onPinChange = () => { throw new TypeError('cannot read properties of undefined'); };
    const run = bridge.runTo(1_000);
    expect(() => ws.receive({ type: 'gpio_change', data: { pin: 4, state: 1, t_ns: 500 } })).toThrow(TypeError);
    await expect(run).rejects.not.toBeInstanceOf(FirmwareRejected);
    await expect(run).rejects.toThrow(/part raised on a worker event: cannot read properties of undefined/);
  });

  it('a crash with no error message rejects an in-flight runTo', async () => {
    const run = bridge.runTo(1_000);
    ws.receive({ type: 'system', data: { event: 'crash', reason: 'worker_exit', code: -6 } });
    await expect(run).rejects.toThrow(/worker crashed.*worker_exit/);
  });

  it('a socket close rejects an in-flight runTo', async () => {
    const run = bridge.runTo(1_000);
    ws.close();
    await expect(run).rejects.toThrow(/WebSocket closed/);
  });

  it('lands timed drives at their instants by parking there first', async () => {
    const park = async (tNs: number) => {
      await vi.waitFor(() => {
        const runs = ws.frames().filter((f) => f.type === 'esp32_run_to');
        expect(runs[runs.length - 1]?.data).toEqual({ t_ns: tNs });
      });
      ws.receive({ type: 'run_stopped', data: { t_ns: tNs } });
    };
    const first = bridge.runTo(1_000);
    await park(1_000);
    await first;
    bridge.sendPinEventAfter(5, false, 1_500);
    bridge.sendPinEventAfter(5, true, 500);
    bridge.sendPinEventAfter(6, true, 500);
    const run = bridge.runTo(5_000);
    await park(1_500);
    await park(2_500);
    await park(5_000);
    await expect(run).resolves.toBe(5_000);
    const trail = ws.frames()
      .filter((f) => f.type === 'esp32_run_to' || f.type === 'esp32_gpio_in')
      .map((f) => (f.type === 'esp32_run_to' ? `run ${f.data?.t_ns}` : `pin ${f.data?.pin}=${f.data?.state}`));
    expect(trail).toEqual(['run 1000', 'run 1500', 'pin 5=1', 'pin 6=1', 'run 2500', 'pin 5=0', 'run 5000']);
  });

  it('refuses a timed drive while the guest runs', async () => {
    const run = bridge.runTo(1_000);
    expect(() => bridge.sendPinEventAfter(5, true, 100)).toThrow(/needs the guest parked/);
    ws.receive({ type: 'run_stopped', data: { t_ns: 1_000 } });
    await run;
    expect(() => bridge.sendPinEventAfter(5, true, 0)).toThrow(/positive delay/);
  });

  it('a reconnect clears the failure', async () => {
    ws.receive({ type: 'error', data: { message: 'boom' } });
    await expect(bridge.runTo(1)).rejects.toThrow(/boom/);
    bridge.disconnect();
    bridge.connect();
    const next = (bridge as unknown as { socket: MockWebSocket }).socket;
    next.open();
    const run = bridge.runTo(5);
    next.receive({ type: 'run_stopped', data: { t_ns: 5 } });
    await expect(run).resolves.toBe(5);
  });
});

describe('Esp32Bridge driven pin levels', () => {
  function gpioFrames(ws: MockWebSocket) {
    return ws.frames().filter((f) => f.type === 'esp32_gpio_in').map((f) => f.data);
  }

  it('replays on start only the levels that were not forgotten', () => {
    const bridge = new Esp32Bridge('replay-test', 'nrf52840-dk');
    bridge.sendPinEvent(3, true);
    bridge.sendPinEvent(4, true);
    bridge.sendPinEventAfter(5, false, 1_000);
    bridge.forgetPinLevels([4, 5]);
    bridge.connect();
    const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
    ws.open();
    expect(gpioFrames(ws)).toEqual([{ pin: 3, state: 1 }]);
    bridge.disconnect();
  });

  it('replays on start the ADC levels that were not forgotten', () => {
    const bridge = new Esp32Bridge('adc-replay-test', 'nrf52840-dk');
    bridge.setAdc(2, 750);
    bridge.setAdc(4, 1200);
    bridge.setAdc(2, 800);
    bridge.forgetAdcLevels([4]);
    bridge.connect();
    const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
    ws.open();
    const adcFrames = ws.frames().filter((f) => f.type === 'esp32_adc_set').map((f) => f.data);
    expect(adcFrames).toEqual([{ channel: 2, millivolts: 800 }]);
    bridge.disconnect();
  });

  it('refuses a timed drive on a board whose worker has none, recording nothing', () => {
    const bridge = new Esp32Bridge('timed-test', 'esp32-s3');
    expect(() => bridge.sendPinEventAfter(5, true, 1_000)).toThrow(/no timed pin drives/);
    bridge.connect();
    const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
    ws.open();
    expect(gpioFrames(ws)).toEqual([]);
    bridge.disconnect();
  });
});

describe('Esp32Bridge non-grading path', () => {
  it('start_esp32 has no grading field and time control is refused', async () => {
    const { bridge, ws } = connectedBridge(false);
    const start = ws.frames().find((f) => f.type === 'start_esp32');
    expect(start?.data && 'grading' in start.data).toBe(false);
    await expect(bridge.runTo(1)).rejects.toThrow(/gradingMode/);
    await expect(bridge.sync()).rejects.toThrow(/gradingMode/);
    bridge.disconnect();
  });

  it('a part raising on a worker event still throws', () => {
    const { bridge, ws } = connectedBridge(false);
    bridge.onPinChange = () => { throw new Error('unsupported'); };
    expect(() => ws.receive({ type: 'gpio_change', data: { pin: 4, state: 1 } })).toThrow(/unsupported/);
    bridge.disconnect();
  });
});

describe('Esp32Bridge BLE peer', () => {
  function nrfBridge(setup: (b: Esp32Bridge) => void): { bridge: Esp32Bridge; ws: MockWebSocket } {
    const bridge = new Esp32Bridge('ble-test', 'nrf52840-dk');
    bridge.gradingMode = true;
    setup(bridge);
    bridge.connect();
    const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
    ws.open();
    return { bridge, ws };
  }
  const withBle = (b: Esp32Bridge) => { b.bleEnabled = true; };
  const startData = (ws: MockWebSocket) => ws.frames().find((f) => f.type === 'start_nrf52')?.data;
  const booted = (ws: MockWebSocket) => ws.receive({ type: 'system', data: { event: 'booted' } });

  it('start_nrf52 carries ble {peer, token} only with a ble part on the canvas', () => {
    const off = nrfBridge(() => {});
    expect(startData(off.ws)).not.toHaveProperty('ble');
    off.bridge.disconnect();
    const bare = nrfBridge(withBle);
    expect(startData(bare.ws)?.ble).toEqual({ peer: null, token: null });
    bare.bridge.disconnect();
    const peer = nrfBridge((b) => {
      b.bleEnabled = true;
      b.blePeer = 'test/x/nrf52840_zephyr/peer.py';
      b.blePeerToken = 'tok';
    });
    expect(startData(peer.ws)?.ble).toEqual({ peer: 'test/x/nrf52840_zephyr/peer.py', token: 'tok' });
    peer.bridge.disconnect();
  });

  it('refuses to connect a ble part off the nRF52840, or a peer without a ble part', () => {
    const esp = new Esp32Bridge('ble-esp', 'esp32-s3');
    esp.bleEnabled = true;
    expect(() => esp.connect()).toThrow("a 'ble' part needs an nRF52840 board; esp32-s3 has no Bluetooth LE emulation");
    const nrf = new Esp32Bridge('ble-no-part', 'nrf52840-dk');
    nrf.blePeer = 'test/x/nrf52840_zephyr/peer.py';
    expect(() => nrf.connect()).toThrow("the BLE peer test/x/nrf52840_zephyr/peer.py needs a 'ble' part on the canvas");
  });

  it('keeps the schema the worker booted with until the next connection', () => {
    const { bridge, ws } = nrfBridge(withBle);
    expect(bridge.blePeerSchema).toBeUndefined();
    ws.receive({ type: 'system', data: { event: 'booted', peer: { actions: ['go'], props: ['n'] } } });
    expect(bridge.blePeerSchema).toEqual({ actions: ['go'], props: ['n'] });
    bridge.disconnect();
    bridge.connect();
    (bridge as unknown as { socket: MockWebSocket }).socket.open();
    expect(bridge.blePeerSchema).toBeUndefined();
    bridge.disconnect();
  });

  it('answers peer calls and state reads by id, in either order', async () => {
    const { bridge, ws } = nrfBridge(withBle);
    booted(ws);
    const call = bridge.peerCall('go');
    const read = bridge.peerState();
    expect(ws.frames().filter((f) => f.type.startsWith('esp32_peer_'))).toEqual([
      { type: 'esp32_peer_call', data: { id: 1, name: 'go' } },
      { type: 'esp32_peer_state', data: { id: 2 } },
    ]);
    let called = false;
    void call.then(() => { called = true; });
    ws.receive({ type: 'peer_result', data: { id: 2, ok: true } });
    ws.receive({ type: 'peer_state', data: { id: 2, state: { n: 3 } } });
    await expect(read).resolves.toEqual({ n: 3 });
    expect(called).toBe(false);
    ws.receive({ type: 'peer_result', data: { id: 1, ok: true } });
    await expect(call).resolves.toBeUndefined();
    bridge.disconnect();
  });

  it("rejects one request with the peer's error and keeps the bridge usable", async () => {
    const { bridge, ws } = nrfBridge(withBle);
    booted(ws);
    const call = bridge.peerCall('boom');
    ws.receive({ type: 'peer_result', data: { id: 1, ok: false, error: 'RuntimeError: x' } });
    await expect(call).rejects.toThrow('peer action boom: RuntimeError: x');
    const read = bridge.peerState();
    ws.receive({ type: 'peer_state', data: { id: 2, error: 'ValueError: y' } });
    await expect(read).rejects.toThrow('peer state: ValueError: y');
    const run = bridge.runTo(10);
    ws.receive({ type: 'run_stopped', data: { t_ns: 10 } });
    await expect(run).resolves.toBe(10);
    bridge.disconnect();
  });

  it('a worker error rejects pending peer requests, and later ones too', async () => {
    const { bridge, ws } = nrfBridge(withBle);
    booted(ws);
    const call = bridge.peerCall('go');
    const read = bridge.peerState();
    ws.receive({ type: 'error', data: { message: 'boom' } });
    await expect(call).rejects.toThrow('worker error: boom');
    await expect(read).rejects.toThrow('worker error: boom');
    await expect(bridge.peerState()).rejects.toThrow('worker error: boom');
    bridge.disconnect();
  });

  it('refuses a peer request until the worker has booted, and keeps no waiter when the send fails', async () => {
    const bridge = new Esp32Bridge('ble-boot', 'nrf52840-dk');
    bridge.gradingMode = true;
    bridge.bleEnabled = true;
    bridge.connect();
    const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
    ws.readyState = 0;
    await expect(bridge.peerState()).rejects.toThrow('esp32_peer_state: the nRF52840 worker has not booted');
    ws.open();
    await expect(bridge.peerCall('go')).rejects.toThrow('esp32_peer_call: the nRF52840 worker has not booted');
    booted(ws);
    const realSend = ws.send;
    ws.send = () => { throw new Error('send failed'); };
    await expect(bridge.peerCall('go')).rejects.toThrow('send failed');
    ws.send = realSend;
    expect((bridge as unknown as { _peerCallWaiters: Map<number, unknown> })._peerCallWaiters.size).toBe(0);
    expect(ws.frames().filter((f) => f.type.startsWith('esp32_peer_'))).toEqual([]);
    bridge.disconnect();
  });

  it('refuses peer requests outside grading mode or off the nRF52840', async () => {
    const live = new Esp32Bridge('ble-live', 'nrf52840-dk');
    await expect(live.peerState()).rejects.toThrow('esp32_peer_state requires gradingMode');
    const { bridge } = connectedBridge(true);
    await expect(bridge.peerCall('go')).rejects.toThrow('esp32_peer_call: BLE peers run in the nRF52840 worker, not on esp32-s3');
    bridge.disconnect();
  });
});
