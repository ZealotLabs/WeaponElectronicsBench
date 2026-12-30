/**
 * connectMcuEdgesToService — bridges MCU pin transitions to the
 * CircuitSimulationService, completing the mixed-mode loop.
 *
 * Without this wiring, the service only re-solves on canvas changes —
 * MCU edges propagate via PinManager → component handlers directly,
 * but SPICE never sees them.  This module:
 *
 *   1. Subscribes to each board's PinManager for every pin on a net the
 *      solve models (NetlistBuilder's `mcuEdgeNets`).
 *   2. On an AVR, solves a pin's change at its CPU cycle and holds the
 *      CPU until the solve publishes; further changes of that pin within
 *      COALESCE_WINDOW_S of simulated time coalesce (last state wins)
 *      into one solve when the window closes, so kHz toggles don't
 *      drown the solver.
 *   3. Calls `service.handleMcuEdge(boardId, pinName, state, vcc)`
 *      which alters the corresponding V source + re-resolves +
 *      publishes the new electrical snapshot.
 *
 * Lifecycle: mount alongside the service in EditorPage.  Re-subscribes
 * when boards change (board lifecycle = new PinManager instance) and when
 * a rebuild changes which pins are on such nets.
 */
import {
  useSimulatorStore,
  getBoardPinManager,
  getBoardSimulator,
} from '../../store/useSimulatorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import { AVRSimulator } from '../AVRSimulator';
import { BOARD_PIN_GROUPS } from './boardPinGroups';
import { pinNameToArduinoPin } from './collectPinStates';
import type { CircuitSimulationService } from './CircuitSimulationService';
import type { PinManager } from '../PinManager';
import { isStm32BoardKind, type BoardKind } from '../../types/board';

/** Simulated time after a pin's solve during which its further changes
 *  coalesce (last state wins) into one solve at the window's end. */
const COALESCE_WINDOW_S = 0.016;

/** Handle returned by connectMcuEdgesToService. */
export interface McuEdgeBridge {
  unsubscribe: () => void;
  /**
   * Solve every pin change still waiting for its coalescing window to close.
   * Returns how many pins were flushed — 0 means nothing was pending. Used by
   * the testbench to drain the MCU→SPICE pipeline while the CPU is parked at
   * an exact cycle.
   */
  flushPending: () => number;
}

/** Coalescing state of one circuit pin on an AVR board. */
interface PinWindow {
  boardId: string;
  pinName: string;
  vcc: number;
  sim: AVRSimulator;
  /** CPU cycle at which the current window closes; changes before it wait. */
  closesAt: number;
  /** Digital level waiting for the window to close. */
  state: boolean | null;
  /** Digital level of the pin's last solve; null after a rebuild or none. */
  solvedState: boolean | null;
  /** A PWM duty change is waiting for the window to close. */
  pwmChanged: boolean;
  closeScheduled: boolean;
}

/**
 * Wire MCU pin transitions to the service.  Returns an unsubscribe
 * handle.  Idempotent — calling twice double-subscribes; callers
 * should hold a single instance per editor mount.
 */
export function connectMcuEdgesToService(service: CircuitSimulationService): McuEdgeBridge {
  // Per-board pin listeners (board pin name → unsubscribe), on the
  // PinManager they were attached to.
  const boardSubs = new Map<string, { pm: PinManager; pins: Map<string, () => void> }>();
  const windows = new Map<string, PinWindow>();
  // AVR simulators whose CPU resets drop their boards' windows (cycles restart at 0).
  const resetSubs = new Map<AVRSimulator, () => void>();

  function pinKey(boardId: string, pinName: string): string {
    return `${boardId}|${pinName}`;
  }

  function solve(boardId: string, pinName: string, state: boolean | null, vcc: number): void {
    // A PWM duty lives in the netlist, so a duty change needs a rebuild; the
    // rebuild also reads the pin's current digital level.
    if (state === null) void service.tick();
    else void service.handleMcuEdge(boardId, pinName, state, vcc);
  }

  function hasPendingChange(w: PinWindow): boolean {
    return w.pwmChanged || (w.state !== null && w.state !== w.solvedState);
  }

  function solveWindow(w: PinWindow): void {
    solve(w.boardId, w.pinName, w.pwmChanged ? null : w.state, w.vcc);
    w.solvedState = w.pwmChanged ? null : w.state;
    w.state = null;
    w.pwmChanged = false;
    w.closesAt = w.sim.getCurrentCycles() + Math.round(COALESCE_WINDOW_S * w.sim.getClockHz());
    w.sim.holdUntil(service.idle());
  }

  function closeWindow(w: PinWindow): void {
    // A window dropped by unsubscribe or a CPU reset no longer owns its pin.
    if (windows.get(pinKey(w.boardId, w.pinName)) !== w) return;
    w.closeScheduled = false;
    if (hasPendingChange(w)) solveWindow(w);
    else w.state = null;
  }

  /**
   * Route one pin change (`state` null = PWM duty change) to the solver. On
   * an AVR the change is solved at its CPU cycle with the CPU held until the
   * solve publishes, so the firmware never reads a voltage older than its own
   * pin writes. Other boards' guests cannot be held from here: their changes
   * go to the solver at once, and the service coalesces them while busy.
   */
  function onPinActivity(boardId: string, pinName: string, state: boolean | null, vcc: number): void {
    const sim = getBoardSimulator(boardId);
    if (!(sim instanceof AVRSimulator)) {
      solve(boardId, pinName, state, vcc);
      return;
    }
    watchCpuResets(boardId, sim);
    const key = pinKey(boardId, pinName);
    let w = windows.get(key);
    if (!w || w.sim !== sim) {
      w = { boardId, pinName, vcc, sim, closesAt: 0, state: null, solvedState: null, pwmChanged: false, closeScheduled: false };
      windows.set(key, w);
    }
    if (state === null) w.pwmChanged = true;
    else w.state = state;
    const now = sim.getCurrentCycles();
    if (now >= w.closesAt) {
      solveWindow(w);
    } else if (!w.closeScheduled) {
      w.closeScheduled = true;
      const open = w;
      sim.scheduleClockEvent(() => closeWindow(open), w.closesAt - now);
    }
  }

  function watchCpuResets(boardId: string, sim: AVRSimulator): void {
    if (resetSubs.has(sim)) return;
    resetSubs.set(sim, sim.onCpuReset(() => {
      for (const [key, w] of Array.from(windows.entries())) {
        if (w.boardId === boardId) windows.delete(key);
      }
    }));
  }

  function flushPending(): number {
    let flushed = 0;
    for (const w of windows.values()) {
      if (!hasPendingChange(w)) continue;
      solveWindow(w);
      flushed++;
    }
    return flushed;
  }

  /**
   * Pin names of this board whose net is in the last solve's `mcuEdgeNets`:
   * the pins whose level changes something the solve models. Before the
   * first solve there are none; that solve reads every pin's current level.
   */
  function pinsInCircuit(boardId: string): Set<string> {
    const { pinNetMap, mcuEdgeNets } = useElectricalStore.getState();
    const pins = new Set<string>();
    for (const [key, net] of pinNetMap) {
      const idx = key.indexOf(':');
      if (idx < 0 || key.slice(0, idx) !== boardId) continue;
      if (mcuEdgeNets.has(net)) pins.add(key.slice(idx + 1));
    }
    return pins;
  }

  function subscribePin(pm: PinManager, boardId: string, pin: number, pinName: string, vcc: number): () => void {
    const unsubLevel = pm.onPinChange(pin, (_p, state) => {
      // Suppress digital edges when the pin has active PWM. The OCR-based
      // PWM duty is converted to a DC-averaged voltage in NetlistBuilder
      // (`state.duty * board.vcc`), giving smooth analog dimming. If we
      // also let the Timer1/Timer2-driven port toggles fire alterSource,
      // each PWM cycle's HIGH/LOW transition would race with the duty
      // average and force the V-source to bounce between 0 and vcc —
      // making `analogWrite(pin, 128)` look like a binary blink instead
      // of a steady 2.5 V (Fade-LED example regression).
      if (pm.getPwmValue(pin) > 0) return;
      onPinActivity(boardId, pinName, state, vcc);
    });
    // Re-tick when PWM duty changes so the duty-averaged V-source picks
    // up new analogWrite values. Without this, duty stays whatever it was
    // at first solve and `analogWrite()` in a loop never updates the
    // visible LED.
    const unsubPwm = pm.onPwmChange(pin, () => onPinActivity(boardId, pinName, null, vcc));
    return () => {
      unsubLevel();
      unsubPwm();
    };
  }

  /**
   * Bring a board's pin listeners in line with pinsInCircuit. Pins that stay
   * keep their listener: dropping and re-adding it would make a backend
   * board stop and restart reporting the pin.
   */
  function syncBoard(boardId: string, boardKind: BoardKind): void {
    const pm = getBoardPinManager(boardId);
    if (!pm) return;
    let subs = boardSubs.get(boardId);
    if (subs && subs.pm !== pm) {
      unsubscribeBoard(boardId);
      subs = undefined;
    }
    if (!subs) {
      subs = { pm, pins: new Map() };
      boardSubs.set(boardId, subs);
    }
    const group = BOARD_PIN_GROUPS[boardKind as keyof typeof BOARD_PIN_GROUPS] ?? BOARD_PIN_GROUPS.default;
    // Pins map as collectPinStates reads them. STM32 outputs are not solve
    // sources (see collectPinStates), so none of its pins are listened to.
    const wantedPins = new Map<string, number>();
    if (!isStm32BoardKind(boardKind)) {
      for (const pinName of pinsInCircuit(boardId)) {
        const pin = pinNameToArduinoPin(pinName, boardKind);
        if (pin >= 0) wantedPins.set(pinName, pin);
      }
    }
    for (const [pinName, pin] of wantedPins) {
      if (!subs.pins.has(pinName)) subs.pins.set(pinName, subscribePin(pm, boardId, pin, pinName, group.vcc));
    }
    for (const [pinName, unsub] of Array.from(subs.pins)) {
      if (wantedPins.has(pinName)) continue;
      unsub();
      subs.pins.delete(pinName);
    }
  }

  function unsubscribeBoard(boardId: string): void {
    const subs = boardSubs.get(boardId);
    if (!subs) return;
    for (const unsub of subs.pins.values()) unsub();
    boardSubs.delete(boardId);
  }

  function syncBoardSubscriptions(): void {
    const boards = useSimulatorStore.getState().boards;
    const wanted = new Set(boards.map((b) => b.id));
    for (const id of Array.from(boardSubs.keys())) {
      if (!wanted.has(id)) unsubscribeBoard(id);
    }
    for (const b of boards) syncBoard(b.id, b.boardKind);
  }

  syncBoardSubscriptions();

  const unsubBoards = useSimulatorStore.subscribe((state, prev) => {
    if (state.boards !== prev.boards) syncBoardSubscriptions();
  });

  // A rebuild publishes a new pinNetMap / mcuEdgeNets: a wire or part
  // change may add or drop pins that need listeners.
  const unsubElectrical = useElectricalStore.subscribe((state, prev) => {
    if (state.pinNetMap === prev.pinNetMap && state.mcuEdgeNets === prev.mcuEdgeNets) return;
    syncBoardSubscriptions();
  });

  const unsubscribe = () => {
    unsubBoards();
    unsubElectrical();
    for (const id of Array.from(boardSubs.keys())) unsubscribeBoard(id);
    windows.clear();
    for (const unsub of resetSubs.values()) unsub();
    resetSubs.clear();
  };

  return { unsubscribe, flushPending };
}
