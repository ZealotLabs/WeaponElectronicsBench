/**
 * Mega ADC injection — pin → channel mapping in setAdcVoltage().
 *
 * Arduino Mega analog pins are 54-69 (A0-A15); the Uno's are 14-19 (A0-A5).
 * The ranges are disjoint, so one helper serves both boards. Before this
 * mapping existed every Mega analog sensor silently failed to inject.
 */

import { describe, it, expect, vi } from 'vitest';
import { setAdcVoltage } from '../simulation/parts/partUtils';

function mockSim(numChannels: number) {
  const adc = { channelValues: new Array(numChannels).fill(undefined) };
  return {
    sim: { getADC: () => adc } as unknown as Parameters<typeof setAdcVoltage>[0],
    adc,
  };
}

describe('setAdcVoltage — AVR pin → ADC channel mapping', () => {
  it('maps Uno pins 14-19 to channels 0-5', () => {
    const { sim, adc } = mockSim(8);
    for (let pin = 14; pin <= 19; pin++) {
      expect(setAdcVoltage(sim, pin, 1.0 + pin)).toBe(true);
      expect(adc.channelValues[pin - 14]).toBe(1.0 + pin);
    }
  });

  it('maps Mega pins 54-69 to channels 0-15', () => {
    const { sim, adc } = mockSim(16);
    for (let pin = 54; pin <= 69; pin++) {
      expect(setAdcVoltage(sim, pin, 0.1 * pin)).toBe(true);
      expect(adc.channelValues[pin - 54]).toBeCloseTo(0.1 * pin, 6);
    }
  });

  it('keeps Mega A0 (54) and A8 (62) on distinct channels', () => {
    const { sim, adc } = mockSim(16);
    setAdcVoltage(sim, 54, 0.75);
    setAdcVoltage(sim, 62, 1.5);
    expect(adc.channelValues[0]).toBe(0.75);
    expect(adc.channelValues[8]).toBe(1.5);
  });

  it('rejects non-ADC pins', () => {
    const { sim } = mockSim(16);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(setAdcVoltage(sim, 13, 2.5)).toBe(false);
    expect(setAdcVoltage(sim, 70, 2.5)).toBe(false);
    warn.mockRestore();
  });

  it('rejects a channel beyond the configured ADC (Mega pin on an 8-channel ADC)', () => {
    const { sim } = mockSim(8);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(setAdcVoltage(sim, 62, 2.5)).toBe(false);
    warn.mockRestore();
  });
});
