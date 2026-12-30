/**
 * Buzzer — silence detection and pulse counting on the CPU cycle clock.
 *
 * The buzzer is a PASSIVE buzzer: it sounds only while a drive waveform is
 * present on the pin. "Silence" means no edge for SILENCE_MS (10 ms) of
 * simulated time — measured from the LAST edge, not from the note's onset, so
 * a note sounding longer than 10 ms must not retire itself mid-note, and a
 * held DC level (a single edge) clicks once and goes quiet. The window has to
 * sit between the edge spacing of the lowest tone (200 Hz → 2.5 ms) and the
 * shortest gap of a beep train (~20–30 ms).
 *
 * The metronome suite (buzzer-metronome.test.ts) covers the audio scheduling
 * via the PWM path; its fake sim has no getCurrentCycles, so the whole
 * cycle-clock path is inert there. This suite is the unit coverage for it:
 * the fake sim exposes a controllable cycle counter and the test drives the
 * digital-edge path (what tone() produces) through onPinChange.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ComplexParts';

// ── Mock audio (same shape as buzzer-metronome.test.ts) ──────────────────────
class MockAudioContext {
  state = 'running';
  destination = {};
  currentTime = 0;
  resume = vi.fn();
  close = vi.fn();
  createOscillator() {
    return {
      type: '',
      frequency: { value: 440 },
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

// ── Fake sim with a controllable cycle clock ─────────────────────────────────
const CLOCK_HZ = 16_000_000;
const CYCLES_PER_MS = CLOCK_HZ / 1000;
const OCR2A = 0xb3;
const TCCR2B = 0xb1;
const ocrFor = (freq: number) => Math.floor(125000 / freq) - 1; // CTC, prescaler 64

let cycles = 0;
let el: any;
let pinCb: ((pin: number, state: boolean) => void) | null = null;
let cleanup: (() => void) | undefined;
let sim: any;

function setup() {
  sim = {
    cpu: { data: new Uint8Array(512).fill(0), cycles: 0 },
    getCurrentCycles: () => cycles,
    getClockHz: () => CLOCK_HZ,
    pinManager: {
      onPwmChange: vi.fn().mockReturnValue(() => {}),
      onPinChange: vi.fn().mockImplementation((_pin: number, cb: any) => {
        pinCb = cb;
        return () => {};
      }),
    },
  };
  el = { addEventListener: vi.fn(), removeEventListener: vi.fn(), playing: false };
  cleanup = PartSimulationRegistry.get('buzzer')!.attachEvents!(el, sim, (name: string) =>
    name === '1' ? 11 : null,
  );
}

function setToneFreq(freq: number) {
  sim.cpu.data[OCR2A] = ocrFor(freq);
  sim.cpu.data[TCCR2B] = 0x04; // CS22 -> prescaler 64
}

// Drive a tone()-style square wave from `fromMs` to `toMs` (sim time).
function squareWave(fromMs: number, toMs: number, halfPeriodMs = 1) {
  let high = true;
  for (let t = fromMs; t < toMs; t += halfPeriodMs) {
    cycles = Math.round(t * CYCLES_PER_MS);
    pinCb!(11, high);
    high = !high;
  }
}

// Move sim time to `ms` and give the 10 ms silence watchdog a chance to run.
function atMs(ms: number) {
  cycles = Math.round(ms * CYCLES_PER_MS);
  vi.advanceTimersByTime(20);
}

beforeEach(() => {
  cycles = 0;
  pinCb = null;
  vi.useFakeTimers();
  vi.stubGlobal('AudioContext', MockAudioContext as unknown as typeof AudioContext);
  setup();
});
afterEach(() => {
  cleanup?.();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Buzzer — cycle-clock silence and pulse counting', () => {
  it('sustains a square wave well past 10 ms (no mid-note retirement)', () => {
    setToneFreq(1000);
    squareWave(0, 80);
    atMs(80); // 80 ms into the note, edges every 1 ms
    expect(el.hasSignal).toBe(true);
    squareWave(80, 200);
    atMs(200);
    expect(el.hasSignal).toBe(true);
    expect(el.pulseRate).toBe(1); // one beep, not one per 10 ms
  });

  it('retires the note 10 ms after the LAST edge, not after the onset', () => {
    setToneFreq(1000);
    squareWave(0, 200); // last edge at 199 ms
    atMs(208); // 9 ms after the last edge
    expect(el.hasSignal).toBe(true);
    atMs(210); // 11 ms after the last edge
    expect(el.hasSignal).toBe(false);
    expect(el.frequency).toBe(0);
  });

  it('a steady 200 Hz tone (edges 2.5 ms apart) is one signal, not a beep train', () => {
    // 200 Hz needs prescaler 256 to fit OCR2A: 16e6 / (2 × 256 × 156) ≈ 200 Hz
    sim.cpu.data[OCR2A] = 155;
    sim.cpu.data[TCCR2B] = 0x06;
    squareWave(0, 1200, 2.5);
    atMs(1200);
    expect(el.hasSignal).toBe(true);
    expect(Math.round(el.frequency)).toBe(200);
    expect(el.pulseRate).toBe(0); // the only onset (t = 0) has aged out of the 1 s window
  });

  it('a 20 ms ON / 30 ms OFF train reads ~20 pulses/s with the signal dropping in each gap', () => {
    setToneFreq(1500);
    for (let i = 0; i < 20; i++) squareWave(i * 50, i * 50 + 20, 0.5); // onsets 0 … 950 ms
    atMs(975); // 5.5 ms after the last edge: the gap is not yet silence
    expect(el.hasSignal).toBe(true);
    atMs(985); // 15.5 ms after the last edge: silence
    expect(el.hasSignal).toBe(false);
    expect(el.pulseRate).toBe(20);
  });

  it('DC hold: a single rising edge clicks once, then reads no signal (passive buzzer)', () => {
    setToneFreq(1000);
    cycles = 0;
    pinCb!(11, true); // digitalWrite(HIGH), held — exactly one edge
    expect(el.hasSignal).toBe(true); // the click
    atMs(60); // pin still "HIGH": no further edges
    expect(el.hasSignal).toBe(false);
    atMs(2500);
    expect(el.hasSignal).toBe(false);
  });

  it('counts one pulse per beep even when the ON phase exceeds 10 ms', () => {
    setToneFreq(1500);
    // 4 beeps/s: 80 ms ON, 170 ms OFF
    for (let i = 0; i < 4; i++) {
      const start = i * 250;
      squareWave(start, start + 80);
      atMs(start + 80 + 60); // let the watchdog retire the note in the gap
      expect(el.hasSignal).toBe(false);
    }
    atMs(990); // all four onsets (0, 250, 500, 750 ms) inside the 1 s window
    expect(el.pulseRate).toBe(4);
  });

  it('drops a pulse aged exactly one second from the trailing window', () => {
    setToneFreq(1000);
    squareWave(10, 12); // one short beep; pulse stamped at 10 ms
    const pulseAt = 10 * CYCLES_PER_MS;
    cycles = pulseAt + CLOCK_HZ - 1;
    expect(el.pulseRate).toBe(1); // one cycle younger than the window: kept
    cycles = pulseAt + CLOCK_HZ;
    expect(el.pulseRate).toBe(0); // exactly one window old: dropped
  });

  it('a retune within a sounding note is not a new pulse', () => {
    setToneFreq(1000);
    squareWave(0, 40);
    expect(el.pulseRate).toBe(1);
    setToneFreq(2000); // pitch sweep, no silence in between
    squareWave(40, 80);
    atMs(80);
    expect(el.hasSignal).toBe(true);
    expect(el.pulseRate).toBe(1);
  });
});

// Bridge boards (backend QEMU / Renode) expose the guest's virtual ns instead
// of a cycle counter, and no timer registers: pitch comes from edge spacing.
describe('Buzzer — bridge virtual clock', () => {
  const NS_PER_MS = 1_000_000;
  let virtualNs = -1;

  function setupBridge() {
    cleanup?.();
    virtualNs = -1;
    sim = {
      getCurrentCycles: () => -1,
      getClockHz: () => 240_000_000,
      getVirtualTimeNs: () => virtualNs,
      pinManager: {
        onPwmChange: vi.fn().mockReturnValue(() => {}),
        onPinChange: vi.fn().mockImplementation((_pin: number, cb: any) => {
          pinCb = cb;
          return () => {};
        }),
      },
    };
    el = { addEventListener: vi.fn(), removeEventListener: vi.fn(), playing: false };
    cleanup = PartSimulationRegistry.get('buzzer')!.attachEvents!(el, sim, (name: string) =>
      name === '1' ? 47 : null,
    );
  }

  function stampedSquareWave(fromMs: number, toMs: number, hz: number) {
    const halfPeriodNs = 500_000_000 / hz;
    let high = true;
    for (let t = fromMs * NS_PER_MS; t < toMs * NS_PER_MS; t += halfPeriodNs) {
      virtualNs = t;
      pinCb!(47, high);
      high = !high;
    }
  }

  it('reads the pitch from rise-to-rise spacing and retires on virtual-time silence', () => {
    setupBridge();
    stampedSquareWave(0, 200, 1000);
    virtualNs = 205 * NS_PER_MS;
    expect(el.hasSignal).toBe(true);
    expect(el.frequency).toBe(1000);
    virtualNs = 215 * NS_PER_MS;
    expect(el.hasSignal).toBe(false);
    expect(el.frequency).toBe(0);

    stampedSquareWave(300, 400, 2000);
    expect(el.hasSignal).toBe(true);
    expect(el.frequency).toBe(2000);
    expect(el.pulseRate).toBe(2);
  });

  it('unstamped edges (no grading clock) keep the note sounding', () => {
    setupBridge();
    pinCb!(47, true);
    pinCb!(47, false);
    vi.advanceTimersByTime(200);
    expect(el.hasSignal).toBe(true);
    expect(el.pulseRate).toBe(0);
  });
});
