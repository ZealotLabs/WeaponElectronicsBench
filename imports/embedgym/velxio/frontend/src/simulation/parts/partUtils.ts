/**
 * partUtils.ts — Shared simulation helpers
 *
 * Provides ADC voltage injection utilities used by both ComplexParts and
 * SensorParts, supporting both AVR (ATmega328p) and RP2040 boards.
 */

import type { AnySimulator } from './PartSimulationRegistry';
import { RP2040Simulator } from '../RP2040Simulator';

/** DOM event fired when a runtime part mutates a user-facing property. */
export const PROPERTY_CHANGE_EVENT = 'velxio:property-change';

export interface PropertyChangeDetail {
  componentId: string;
  propName: string;
  value: unknown;
}

/**
 * Dispatch a property change so the canvas can route it through
 * `updateComponent()`. Parts call this whenever a DOM / sensor-panel value
 * mutates so the SPICE netlist memo invalidates and the next `maybeSolve()`
 * picks up the change. Parts stay decoupled from Zustand — `SimulatorCanvas`
 * is the single listener that applies the update.
 */
export function emitPropertyChange(componentId: string, propName: string, value: unknown): void {
  if (typeof window === 'undefined') return;
  if (typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
  const detail: PropertyChangeDetail = { componentId, propName, value };
  window.dispatchEvent(new CustomEvent(PROPERTY_CHANGE_EVENT, { detail }));
}

/**
 * Drive `pin` to `state` `delayS` seconds of simulated time from now, on the
 * board's own clock: the ESP32 / nRF bridge shim's virtual ns, else the CPU
 * cycle counter (AVR / RP2040). A board with neither raises.
 */
export function drivePinAfter(simulator: AnySimulator, pin: number, state: boolean, delayS: number): void {
  const sim = simulator as any;
  if (typeof sim.sendPinEventAfter === 'function') {
    sim.sendPinEventAfter(pin, state, Math.round(delayS * 1e9));
  } else if (typeof sim.schedulePinChange === 'function') {
    sim.schedulePinChange(pin, state, sim.getCurrentCycles() + Math.round(delayS * sim.getClockHz()));
  } else {
    throw new Error(`pin ${pin}: the simulator has no timed pin drives`);
  }
}

/**
 * Simulated time in seconds on the clock drivePinAfter uses: the bridge
 * shim's virtual time, else the CPU cycle counter. Raises when the board has
 * not reported one (a bridge before its first stamped event, or in live mode).
 */
export function simNowS(simulator: AnySimulator): number {
  const sim = simulator as any;
  if (typeof sim.getVirtualTimeNs === 'function') {
    const ns: number = sim.getVirtualTimeNs();
    if (ns < 0) throw new Error('the board has not reported a simulated time');
    return ns / 1e9;
  }
  return sim.getCurrentCycles() / sim.getClockHz();
}

/** Read the ADC instance from the simulator (returns null if not initialized) */
export function getADC(avrSimulator: AnySimulator): any | null {
  return (avrSimulator as any).getADC?.() ?? null;
}

/**
 * Write an analog voltage to an ADC channel, supporting AVR, RP2040, and ESP32.
 *
 * AVR:    pins 14-19 (Uno A0-A5) → channels 0-5 and pins 54-69 (Mega A0-A15)
 *         → channels 0-15, voltage stored directly (0-5V). The two ranges are
 *         disjoint, so the caller need not tell us which board this is.
 * RP2040: GPIO 26-29 → ADC channels 0-3, converted to 12-bit value (0-4095)
 * ESP32:  GPIO 36-39 → ADC1 channels 0-3 and GPIO 32-35 → ADC1 channels 4-7;
 *         on the -S3, GPIO 1-10 → ADC1 channels 0-9 and GPIO 11-20 → ADC2
 *         channels 0-9. Sent via WebSocket bridge.
 *
 * Returns true if the voltage was successfully injected.
 */
export function setAdcVoltage(simulator: AnySimulator, pin: number, voltage: number): boolean {
  // ESP32 BridgeShim: delegate to bridge via WebSocket
  if (typeof (simulator as any).setAdcVoltage === 'function') {
    return (simulator as any).setAdcVoltage(pin, voltage);
  }
  // RP2040: GPIO26-29 → ADC channels 0-3
  if (simulator instanceof RP2040Simulator) {
    if (pin >= 26 && pin <= 29) {
      const channel = pin - 26;
      // RP2040 ADC: 12-bit, 3.3V reference
      const adcValue = Math.round((voltage / 3.3) * 4095);
      simulator.setADCValue(channel, adcValue);
      return true;
    }
    console.warn(`[setAdcVoltage] RP2040 pin ${pin} is not an ADC pin (26-29)`);
    return false;
  }
  // AVR: Uno pins 14-19 → channels 0-5; Mega pins 54-69 → channels 0-15
  let channel: number;
  if (pin >= 14 && pin <= 19) channel = pin - 14;
  else if (pin >= 54 && pin <= 69) channel = pin - 54;
  else {
    console.warn(`[setAdcVoltage] AVR pin ${pin} is not an ADC pin (14-19 or 54-69)`);
    return false;
  }
  const adc = getADC(simulator);
  if (!adc) return false;
  if (channel >= adc.channelValues.length) {
    console.warn(
      `[setAdcVoltage] channel ${channel} exceeds the ${adc.channelValues.length}-channel ADC ` +
        `configured for this board — check the board variant`,
    );
    return false;
  }
  adc.channelValues[channel] = voltage;
  return true;
}
