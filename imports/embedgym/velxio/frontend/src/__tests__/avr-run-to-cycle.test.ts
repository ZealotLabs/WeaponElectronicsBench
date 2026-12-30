/**
 * AVRSimulator.runToCycle — cycle-exact pause API used by the testbench.
 *
 * The run loop must park at the first instruction boundary at/after the
 * target cycle (overshoot ≤ one instruction), execute nothing while parked,
 * resume when a later target raises the ceiling, and fail waiters loudly on
 * stop() rather than hanging them.
 *
 * rAF is pumped manually with explicit timestamps so each frame's instruction
 * budget is deterministic.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { FirmwareRejected } from '../simulation/FirmwareRejected';
import { loadPythonModels } from '../simulation/python/PythonModels';

// Same 5-instruction program as AVRSimulator.test.ts: set pin 13 HIGH, then
// RJMP-to-self forever (2-cycle instruction, so overshoot is at most 2).
const BLINK_HEX = ':0A0000000FEF04B900E205B9FFCFCD\n' + ':00000001FF\n';

// Longest AVR instruction the loop can overshoot by.
const MAX_INSTRUCTION_CYCLES = 4;

let rafQueue: FrameRequestCallback[] = [];

/** Run every currently-scheduled frame callback with the given timestamp. */
function pump(timestampMs: number) {
  const cbs = rafQueue;
  rafQueue = [];
  for (const cb of cbs) cb(timestampMs);
}

beforeEach(() => {
  rafQueue = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

function makeRunningSim(pinManager = new PinManager()): AVRSimulator {
  const sim = new AVRSimulator(pinManager);
  sim.loadHex(BLINK_HEX);
  sim.start();
  return sim;
}

describe('AVRSimulator.runToCycle', () => {
  it('parks within one instruction of the target', async () => {
    const sim = makeRunningSim();
    const p = sim.runToCycle(1000);
    pump(50); // 50 ms budget = 800k instructions — far past the target
    await p;
    expect(sim.getCurrentCycles()).toBeGreaterThanOrEqual(1000);
    expect(sim.getCurrentCycles()).toBeLessThan(1000 + MAX_INSTRUCTION_CYCLES);
    sim.stop();
  });

  it('parked frames execute zero cycles but keep the loop scheduled', async () => {
    const sim = makeRunningSim();
    const p = sim.runToCycle(1000);
    pump(50);
    await p;
    const parkedAt = sim.getCurrentCycles();
    pump(100);
    pump(150);
    expect(sim.getCurrentCycles()).toBe(parkedAt);
    expect(rafQueue.length).toBeGreaterThan(0); // loop still alive while parked
    sim.stop();
  });

  it('a later target resumes and parks again exactly', async () => {
    const sim = makeRunningSim();
    const p1 = sim.runToCycle(1000);
    pump(50);
    await p1;
    const p2 = sim.runToCycle(5000);
    pump(100);
    await p2;
    expect(sim.getCurrentCycles()).toBeGreaterThanOrEqual(5000);
    expect(sim.getCurrentCycles()).toBeLessThan(5000 + MAX_INSTRUCTION_CYCLES);
    sim.stop();
  });

  it('an already-passed target resolves immediately without advancing', async () => {
    const sim = makeRunningSim();
    const p = sim.runToCycle(1000);
    pump(50);
    await p;
    const parkedAt = sim.getCurrentCycles();
    await sim.runToCycle(500); // stale lower target: resolves, must not un-park
    pump(100);
    expect(sim.getCurrentCycles()).toBe(parkedAt);
    sim.stop();
  });

  it('stop() rejects a pending waiter instead of hanging it', async () => {
    const sim = makeRunningSim();
    const p = sim.runToCycle(1_000_000_000);
    sim.stop();
    await expect(p).rejects.toThrow('simulator stopped before reaching target cycle');
  });

  it('a part refusing an operation rejects the waiter as the firmware\'s failure', async () => {
    const pins = new PinManager();
    pins.onPinChange(13, () => { throw new Error('part: unsupported'); });
    const sim = makeRunningSim(pins);
    const p = sim.runToCycle(1000);
    pump(50);
    await expect(p).rejects.toBeInstanceOf(FirmwareRejected);
    await expect(p).rejects.toThrow("simulated hardware rejected the firmware's operation: part: unsupported");
  });

  it('a part bug rejects the waiter as a simulator error', async () => {
    const pins = new PinManager();
    pins.onPinChange(13, () => { throw new TypeError('part bug'); });
    const sim = makeRunningSim(pins);
    const p = sim.runToCycle(1000);
    pump(50);
    await expect(p).rejects.not.toBeInstanceOf(FirmwareRejected);
    await expect(p).rejects.toThrow('simulator raised: part bug');
  });

  it('rejects when the simulator is not running', async () => {
    const sim = new AVRSimulator(new PinManager());
    sim.loadHex(BLINK_HEX);
    await expect(sim.runToCycle(10)).rejects.toThrow('simulator not running');
  });

  it('preserves a part rejection reason for every pending cycle waiter', async () => {
    await loadPythonModels();
    const sim = makeRunningSim();
    expect(sim.registerSensor('hmc5883l', 200 + 0x1e, { addr: 0x1e })).toBe(true);
    const dev = sim.getI2CBus().listDevices().find((device) => device.address === 0x1e)!;
    sim.scheduleClockEvent(() => {
      dev.acknowledgeAddress!(true);
      dev.writeByte(0);
      dev.writeByte(0x1c);
    }, 100);
    const first = sim.runToCycle(1000);
    const second = sim.runToCycle(2000);
    pump(50);
    for (const pending of [first, second]) {
      await expect(pending).rejects.toThrow(
        "simulated hardware rejected the firmware's operation: hmc5883l: reserved output rate or measurement configuration",
      );
    }
    expect(sim.isRunning()).toBe(false);
  });

  it('rejects when no program is loaded', async () => {
    const sim = new AVRSimulator(new PinManager());
    await expect(sim.runToCycle(10)).rejects.toThrow('no program loaded');
  });
});
