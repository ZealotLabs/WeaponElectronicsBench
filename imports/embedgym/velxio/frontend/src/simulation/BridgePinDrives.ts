/**
 * BridgePinDrives — AVRSimulator's physical pin-drive API for the boards that
 * run in a backend worker (ESP32-S3 QEMU, nRF52840 Renode), so level parts
 * (L298N, line sensor) attach there the same way.
 *
 * - MCU → part: a pin's mode comes from the worker's `gpio_dir` (and pulls:
 *   `gpio_pull` on ESP32-S3, the `pull` of `gpio_dir` on nRF52840), its output
 *   level from the PinManager edges, and a hardware PWM waveform from the
 *   duty/frequency events the PinManager relays (no pin edges).
 * - Part → MCU: the drives a part sets on an input pin resolve to a logic level
 *   that goes to the worker as a pin event (`setPinState`'s path).
 *
 * Times are the worker's virtual ns (`Esp32Bridge.virtualTimeNs`).
 */
import type { BoardKind } from '../types/board';
import type { PinMode } from './AVRSimulator';
import type { PinManager } from './PinManager';
import { resolvePinVoltage, validatePinDrive, type PinDrive } from './PhysicalPinDrives';
import { BOARD_PIN_GROUPS } from './spice/boardPinGroups';

export type BridgePinMode = PinMode | 'input-pulldown';

/** A pin's hardware PWM waveform: HIGH for the first `duty` of each period,
 *  periods counted from `originNs`, the instant the waveform started at this
 *  frequency (a duty change keeps the phase). */
export interface BridgePinPwm {
  duty: number;
  frequencyHz: number;
  originNs: number;
}

/** The Esp32Bridge surface this adapter uses. */
export interface BridgePinSource {
  readonly boardKind: BoardKind;
  readonly virtualTimeNs: number;
  onPinDir: ((gpioPin: number, dir: 0 | 1, pull?: 0 | 1 | 2) => void) | null;
  onPinPull: ((gpioPin: number, pull: 0 | 1 | 2) => void) | null;
  onConnected: (() => void) | null;
  sendPinEvent(gpioPin: number, state: boolean): void;
  forgetPinLevels(gpioPins: Iterable<number>): void;
}

// Datasheet input thresholds (VIL max, VIH min) and typical internal pull
// resistance at VDD 3.3 V. Outputs are nominal push-pull, as on the AVR.
const BOARD_IO: Partial<Record<BoardKind, { vdd: number; vil: number; vih: number; pull: number }>> = {
  'esp32-s3': { vdd: 3.3, vil: 0.25 * 3.3, vih: 0.75 * 3.3, pull: 45_000 },
  'nrf52840-dk': { vdd: 3.3, vil: 0.3 * 3.3, vih: 0.7 * 3.3, pull: 13_000 },
};
const OUTPUT_RESISTANCE = 25;

export class BridgePinDrives {
  private dirs = new Map<number, 0 | 1>();
  private pulls = new Map<number, 0 | 1 | 2>();
  private pwm = new Map<number, BridgePinPwm>();
  private externals = new Map<number, Map<string, PinDrive | null>>();
  private sentLevels = new Map<number, boolean>();
  // Pins whose PinManager edges and PWM are followed, with their last mode.
  private watched = new Map<number, BridgePinMode | 'pwm'>();
  private resolvedListeners = new Map<number, Set<() => void>>();
  private modeListeners = new Map<number, Set<(mode: BridgePinMode) => void>>();
  private resetListeners = new Set<() => void>();

  private bridge: BridgePinSource;
  private pinManager: PinManager;

  constructor(bridge: BridgePinSource, pinManager: PinManager) {
    this.bridge = bridge;
    this.pinManager = pinManager;
    bridge.onPinDir = (pin, dir, pull) => {
      this.dirs.set(pin, dir);
      if (pull !== undefined) this.pulls.set(pin, pull);
      this.changed(pin);
    };
    // The store installs its netlist pull handler before building the shim.
    const netlistPull = bridge.onPinPull;
    bridge.onPinPull = (pin, pull) => {
      netlistPull?.(pin, pull);
      this.pulls.set(pin, pull);
      this.changed(pin);
    };
    bridge.onConnected = () => {
      this.dirs.clear();
      this.pulls.clear();
      this.pwm.clear();
      for (const pin of this.watched.keys()) this.changed(pin);
      for (const callback of [...this.resetListeners]) callback();
    };
  }

  private get io() {
    const io = BOARD_IO[this.bridge.boardKind];
    if (!io) throw new Error(`physical pin drives are not modeled on ${this.bridge.boardKind}`);
    return io;
  }

  getPinMode(pin: number): BridgePinMode {
    this.watch(pin);
    return this.modeOf(pin);
  }

  /** The pin's PWM waveform, or null while it holds a level. */
  getPinPwm(pin: number): BridgePinPwm | null {
    this.watch(pin);
    const pwm = this.waveformOf(pin);
    return pwm && { ...pwm };
  }

  /** The MCU's own drive on a pin in `mode`; null for a bare input. */
  mcuPinDrive(mode: BridgePinMode): PinDrive | null {
    const { vdd, pull } = this.io;
    if (mode === 'output-high') return { voltage: vdd, resistance: OUTPUT_RESISTANCE };
    if (mode === 'output-low') return { voltage: 0, resistance: OUTPUT_RESISTANCE };
    if (mode === 'input-pullup') return { voltage: vdd, resistance: pull };
    if (mode === 'input-pulldown') return { voltage: 0, resistance: pull };
    if (mode === 'input') return null;
    throw new Error(`physical pin drive: unknown mode ${mode}`);
  }

  onPinModeChange(pin: number, callback: (mode: BridgePinMode) => void): () => void {
    this.watch(pin);
    return this.listen(this.modeListeners, pin, callback);
  }

  /** `callback` runs whenever the pin's level may have changed: an MCU edge,
   *  mode or PWM change, or a part's drive. */
  onResolvedPinVoltage(pin: number, callback: () => void): () => void {
    this.watch(pin);
    return this.listen(this.resolvedListeners, pin, callback);
  }

  onCpuReset(callback: () => void): () => void {
    this.resetListeners.add(callback);
    return () => { this.resetListeners.delete(callback); };
  }

  setExternalPinDrive(pin: number, owner: string, drive: PinDrive | null): void {
    if (drive !== null) validatePinDrive(drive);
    this.watch(pin);
    let sources = this.externals.get(pin);
    if (!sources) { sources = new Map(); this.externals.set(pin, sources); }
    sources.set(owner, drive);
    this.resolve(pin);
  }

  removeExternalPinDrive(pin: number, owner: string): void {
    const sources = this.externals.get(pin);
    if (!sources) return;
    sources.delete(owner);
    if (sources.size === 0) {
      this.externals.delete(pin);
      this.sentLevels.delete(pin);
      this.bridge.forgetPinLevels([pin]);
    }
    this.resolve(pin);
  }

  hasExternalPinDrive(pin: number): boolean {
    return this.externals.has(pin);
  }

  getResolvedPinVoltage(pin: number): number | null {
    const own = this.mcuPinDrive(this.getPinMode(pin));
    return resolvePinVoltage([...(this.externals.get(pin)?.values() ?? []), own]);
  }

  private listen<T>(listeners: Map<number, Set<T>>, pin: number, callback: T): () => void {
    let set = listeners.get(pin);
    if (!set) { set = new Set(); listeners.set(pin, set); }
    set.add(callback);
    return () => {
      set!.delete(callback);
      if (set!.size === 0) listeners.delete(pin);
    };
  }

  private watch(pin: number): void {
    if (this.watched.has(pin)) return;
    this.pinManager.onPinChange(pin, () => this.changed(pin));
    this.pinManager.onPwmChange(pin, (_pin: number, duty: number, _timeMs?: number, frequencyHz?: number) => {
      this.setPwm(pin, duty, frequencyHz ?? 0);
      this.changed(pin);
    });
    const duty = this.pinManager.getPwmValue(pin);
    if (duty > 0) this.setPwm(pin, duty, this.pinManager.getPwmFrequency(pin) ?? 0);
    this.watched.set(pin, this.modeKey(pin));
  }

  private setPwm(pin: number, duty: number, frequencyHz: number): void {
    const waveform = duty > 0 && duty < 1;
    if (waveform && !(frequencyHz > 0)) throw new Error(`GPIO ${pin}: PWM duty ${duty} has no frequency`);
    const previous = this.waveformOf(pin);
    const keepsPhase = waveform && previous?.frequencyHz === frequencyHz;
    this.pwm.set(pin, { duty, frequencyHz, originNs: keepsPhase ? previous!.originNs : this.bridge.virtualTimeNs });
  }

  private waveformOf(pin: number): BridgePinPwm | null {
    const pwm = this.pwm.get(pin);
    return pwm && pwm.duty > 0 && pwm.duty < 1 ? pwm : null;
  }

  private modeOf(pin: number): BridgePinMode {
    if (this.waveformOf(pin)) throw new Error(`GPIO ${pin} carries a PWM waveform; read getPinPwm`);
    // A saturated duty is the peripheral holding the pad HIGH.
    if ((this.pwm.get(pin)?.duty ?? 0) >= 1) return 'output-high';
    if (this.dirs.get(pin) === 1) return this.pinManager.getPinState(pin) ? 'output-high' : 'output-low';
    const pull = this.pulls.get(pin) ?? 0;
    return pull === 1 ? 'input-pullup' : pull === 2 ? 'input-pulldown' : 'input';
  }

  private modeKey(pin: number): BridgePinMode | 'pwm' {
    return this.waveformOf(pin) ? 'pwm' : this.modeOf(pin);
  }

  private changed(pin: number): void {
    if (!this.watched.has(pin)) return;
    const key = this.modeKey(pin);
    if (key !== this.watched.get(pin)) {
      this.watched.set(pin, key);
      if (key !== 'pwm') for (const callback of [...(this.modeListeners.get(pin) ?? [])]) callback(key);
    }
    this.resolve(pin);
  }

  private resolve(pin: number): void {
    const sources = this.externals.get(pin);
    if (sources && !this.waveformOf(pin)) {
      const mode = this.modeOf(pin);
      if (mode !== 'output-high' && mode !== 'output-low') {
        const voltage = resolvePinVoltage([...sources.values(), this.mcuPinDrive(mode)]);
        const { vil, vih } = this.io;
        const vmax = BOARD_PIN_GROUPS[this.bridge.boardKind].gpio_vmax!;
        if (voltage !== null && voltage > vmax) {
          throw new Error(`GPIO ${pin}: part drives resolve to ${voltage.toFixed(2)} V, above its ${vmax} V limit (not 5 V tolerant)`);
        }
        if (voltage !== null && voltage > vil && voltage < vih) {
          throw new Error(`GPIO ${pin}: part drives resolve to ${voltage.toFixed(2)} V, between VIL ${vil.toFixed(3)} V and VIH ${vih.toFixed(3)} V`);
        }
        const level = voltage === null ? null : voltage >= vih;
        if (level !== null && this.sentLevels.get(pin) !== level) {
          this.sentLevels.set(pin, level);
          this.bridge.sendPinEvent(pin, level);
        }
      }
    }
    for (const callback of [...(this.resolvedListeners.get(pin) ?? [])]) callback();
  }
}
