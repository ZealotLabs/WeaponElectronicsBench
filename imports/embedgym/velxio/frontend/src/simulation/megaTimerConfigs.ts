import { AVRTimer, timer0Config, timer1Config, timer2Config, portBConfig, portDConfig, portEConfig, portGConfig, portHConfig, portLConfig } from 'avr8js';
import type { CPU } from 'avr8js';
import type { AVRTimerConfig } from 'avr8js/dist/esm/peripherals/timer';

export const megaTimerConfigs: AVRTimerConfig[] = [
  { ...timer0Config, compAInterrupt: 0x2a, compBInterrupt: 0x2c, ovfInterrupt: 0x2e,
    compPortA: portBConfig.PORT, compPinA: 7, compPortB: portGConfig.PORT, compPinB: 5,
    externalClockPort: portDConfig.PORT, externalClockPin: 7 },
  { ...timer1Config, captureInterrupt: 0x20, compAInterrupt: 0x22, compBInterrupt: 0x24, compCInterrupt: 0x26, ovfInterrupt: 0x28,
    OCRC: 0x8c, OCFC: 8, OCIEC: 8,
    compPortA: portBConfig.PORT, compPinA: 5, compPortB: portBConfig.PORT, compPinB: 6, compPortC: portBConfig.PORT, compPinC: 7,
    externalClockPort: portDConfig.PORT, externalClockPin: 6 },
  { ...timer2Config, compAInterrupt: 0x1a, compBInterrupt: 0x1c, ovfInterrupt: 0x1e,
    compPortA: portBConfig.PORT, compPinA: 4, compPortB: portHConfig.PORT, compPinB: 6 },
  { ...timer1Config, captureInterrupt: 0x3e, compAInterrupt: 0x40, compBInterrupt: 0x42, compCInterrupt: 0x44, ovfInterrupt: 0x46,
    TIFR: 0x38, TIMSK: 0x71, TCCRA: 0x90, TCCRB: 0x91, TCCRC: 0x92, TCNT: 0x94, ICR: 0x96, OCRA: 0x98, OCRB: 0x9a, OCRC: 0x9c,
    OCFC: 8, OCIEC: 8,
    compPortA: portEConfig.PORT, compPinA: 3, compPortB: portEConfig.PORT, compPinB: 4, compPortC: portEConfig.PORT, compPinC: 5,
    externalClockPort: portEConfig.PORT, externalClockPin: 6 },
  { ...timer1Config, captureInterrupt: 0x52, compAInterrupt: 0x54, compBInterrupt: 0x56, compCInterrupt: 0x58, ovfInterrupt: 0x5a,
    TIFR: 0x39, TIMSK: 0x72, TCCRA: 0xa0, TCCRB: 0xa1, TCCRC: 0xa2, TCNT: 0xa4, ICR: 0xa6, OCRA: 0xa8, OCRB: 0xaa, OCRC: 0xac,
    OCFC: 8, OCIEC: 8,
    compPortA: portHConfig.PORT, compPinA: 3, compPortB: portHConfig.PORT, compPinB: 4, compPortC: portHConfig.PORT, compPinC: 5,
    externalClockPort: portHConfig.PORT, externalClockPin: 7 },
  { ...timer1Config, captureInterrupt: 0x5c, compAInterrupt: 0x5e, compBInterrupt: 0x60, compCInterrupt: 0x62, ovfInterrupt: 0x64,
    TIFR: 0x3a, TIMSK: 0x73, TCCRA: 0x120, TCCRB: 0x121, TCCRC: 0x122, TCNT: 0x124, ICR: 0x126, OCRA: 0x128, OCRB: 0x12a, OCRC: 0x12c,
    OCFC: 8, OCIEC: 8,
    compPortA: portLConfig.PORT, compPinA: 3, compPortB: portLConfig.PORT, compPinB: 4, compPortC: portLConfig.PORT, compPinC: 5,
    externalClockPort: portLConfig.PORT, externalClockPin: 2 },
];

export function createMegaTimer(cpu: CPU, config: AVRTimerConfig): AVRTimer {
  const timer = new AVRTimer(cpu, config);
  if (!config.OCRC) return timer;
  // avr8js 0.21 implements channel C comparisons but omits its Fast PWM
  // BOTTOM update and interrupt enable/clear hooks.
  const internal = timer as any;
  const count = timer.count;
  timer.count = (reschedule, external) => {
    const elapsed = cpu.cycles - internal.lastCycle;
    const advances = (internal.divider && elapsed >= internal.divider) || external;
    const ticks = external ? 1 : Math.floor(elapsed / internal.divider);
    const bottom = advances && [5, 6, 7, 14, 15].includes(timer.WGM) && timer.debugTCNT + ticks > timer.TOP;
    count(reschedule, external);
    if (bottom && internal.compC) internal.updateCompPin(internal.compC, 'C', true);
  };
  const maskHook = cpu.writeHooks[config.TIMSK]!;
  cpu.writeHooks[config.TIMSK] = (value, old, address, mask) => {
    const result = maskHook(value, old, address, mask);
    cpu.updateInterruptEnable(internal.OCFC, value);
    return result;
  };
  const flagHook = cpu.writeHooks[config.TIFR]!;
  cpu.writeHooks[config.TIFR] = (value, old, address, mask) => {
    const previousC = cpu.data[config.TIFR] & config.OCFC;
    const result = flagHook(value, old, address, mask);
    if (!(value & config.OCFC)) cpu.data[config.TIFR] = (cpu.data[config.TIFR] & ~config.OCFC) | previousC;
    cpu.clearInterruptByFlag(internal.OCFC, value);
    return result;
  };
  return timer;
}
