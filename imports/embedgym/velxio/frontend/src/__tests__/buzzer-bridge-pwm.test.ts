/**
 * Buzzer on a bridge board (backend QEMU / Renode) driven by hardware PWM.
 *
 * The pin reports no edges while the peripheral runs, and there are no AVR
 * timer registers to read: the pitch is the frequency the worker's pwm_duty
 * event carries. Covers the whole seam: the WebSocket frame through
 * Esp32Bridge, PinManager's arity dispatch, and the buzzer part.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { PinManager } from '../simulation/PinManager';
import { Esp32Bridge } from '../simulation/Esp32Bridge';
import '../simulation/parts/ComplexParts';

class MockAudioContext {
  state = 'running';
  destination = {};
  currentTime = 0;
  resume = vi.fn();
  close = vi.fn();
  createOscillator() {
    return {
      type: '',
      frequency: { value: 0 },
      connect: vi.fn(),
      disconnect: vi.fn(),
      onended: null,
      start: vi.fn(),
      stop: vi.fn(),
    };
  }
  createGain() {
    return {
      gain: { value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  }
}

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e?: unknown) => void) | null = null;
  onerror: ((e?: unknown) => void) | null = null;
  send() {}
  close() {
    this.readyState = MockWebSocket.CLOSED;
  }
  receive(payload: object) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const BUZZER_PIN = 47;
const NS_PER_MS = 1_000_000;

let bridge: Esp32Bridge;
let ws: MockWebSocket;
let pinManager: PinManager;
let el: any;
let cleanup: (() => void) | undefined;

function pwmDuty(tMs: number, duty: number, frequency: number) {
  ws.receive({
    type: 'pwm_duty',
    data: { pin: BUZZER_PIN, duty, frequency, t_ns: tMs * NS_PER_MS },
  });
}

function gpioChange(tNs: number, state: 0 | 1) {
  ws.receive({ type: 'gpio_change', data: { pin: BUZZER_PIN, state, t_ns: tNs } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioContext', MockAudioContext as unknown as typeof AudioContext);
  vi.stubGlobal('WebSocket', MockWebSocket);
  pinManager = new PinManager();
  bridge = new Esp32Bridge('nrf52840-dk', 'nrf52840-dk' as any);
  bridge.connect();
  ws = (bridge as any).socket as MockWebSocket;
  bridge.onPwmDuty = (d) => pinManager.updatePwm(d.pin, d.duty, undefined, d.frequency);
  bridge.onPinChange = (pin, state) => pinManager.triggerPinChange(pin, state, 'mcu');
  const sim = { pinManager, getVirtualTimeNs: () => bridge.virtualTimeNs };
  el = { addEventListener: vi.fn(), removeEventListener: vi.fn(), playing: false };
  cleanup = PartSimulationRegistry.get('buzzer')!.attachEvents!(el, sim as any, (name: string) =>
    name === '1' ? BUZZER_PIN : null,
  );
});
afterEach(() => {
  cleanup?.();
  bridge.disconnect();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Buzzer — bridge board hardware PWM', () => {
  it('takes the pitch from the pwm_duty event', () => {
    pwmDuty(0, 0.5, 1000);
    expect(el.hasSignal).toBe(true);
    expect(el.frequency).toBe(1000);
  });

  it('keeps sounding with no edges, however long the tone lasts', () => {
    pwmDuty(0, 0.5, 1000);
    ws.receive({ type: 'run_stopped', data: { t_ns: 900 * NS_PER_MS } });
    expect(el.hasSignal).toBe(true);
    expect(el.frequency).toBe(1000);
  });

  it('follows a retune at an unchanged duty', () => {
    pwmDuty(0, 0.5, 8_000_000 / 21333);
    expect(el.frequency).toBeCloseTo(375.006, 3);
    pwmDuty(1000, 0.5, 1600);
    expect(el.hasSignal).toBe(true);
    expect(el.frequency).toBe(1600);
  });

  it('duty 0 is silence', () => {
    pwmDuty(0, 0.5, 1000);
    pwmDuty(1000, 0, 0);
    expect(el.hasSignal).toBe(false);
    expect(el.frequency).toBe(0);
  });

  it('a constant HIGH level is no waveform', () => {
    pwmDuty(0, 0.5, 1000);
    pwmDuty(1000, 1, 0);
    expect(el.hasSignal).toBe(false);
    expect(el.frequency).toBe(0);
  });

  it('stamps each beep with the event time, so pulseRate counts them', () => {
    for (const startMs of [0, 250, 500, 750]) {
      pwmDuty(startMs, 0.5, 1500);
      pwmDuty(startMs + 100, 0, 0);
    }
    expect(el.pulseRate).toBe(4);
    ws.receive({ type: 'run_stopped', data: { t_ns: 1600 * NS_PER_MS } });
    expect(el.pulseRate).toBe(1);
  });

  it('a PWM change with no frequency raises instead of assuming a pitch', () => {
    expect(() => pinManager.updatePwm(BUZZER_PIN, 0.5)).toThrow(/no frequency/);
    expect(el.frequency).toBeUndefined();
  });

  it('never reports a pitch the firmware did not set', () => {
    const seen: number[] = [];
    for (const [tMs, duty, hz] of [
      [0, 0.5, 1000],
      [100, 0.25, 1000],
      [200, 0.5, 523.25],
      [300, 0, 0],
      [400, 0.5, 2000],
    ]) {
      pwmDuty(tMs, duty, hz);
      seen.push(el.frequency);
    }
    expect(seen).toEqual([1000, 1000, 523.25, 0, 2000]);
  });
});

describe('Buzzer — bridge board GPIO tone next to the PWM source', () => {
  it('still reads the pitch from stamped rise-to-rise spacing', () => {
    const halfPeriodNs = 500_000; // 1 kHz
    for (let i = 0; i < 40; i++) gpioChange(i * halfPeriodNs, i % 2 === 0 ? 1 : 0);
    expect(el.hasSignal).toBe(true);
    expect(el.frequency).toBe(1000);
    ws.receive({ type: 'run_stopped', data: { t_ns: 100 * NS_PER_MS } });
    expect(el.hasSignal).toBe(false);
    expect(el.frequency).toBe(0);
  });
});
