import { describe, expect, it, vi } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { megaTimerConfigs } from '../simulation/megaTimerConfigs';

vi.stubGlobal('requestAnimationFrame', () => 1);
vi.stubGlobal('cancelAnimationFrame', vi.fn());
const pads = [[13, 4], [11, 12, 13], [10, 9], [5, 2, 3], [6, 7, 8], [46, 45, 44]];
function advance(cpu: any, cycles: number) {
  const stop = cpu.cycles + cycles;
  while (cpu.cycles < stop) { cpu.cycles++; cpu.tick(); }
}
function write16(cpu: any, address: number, value: number) {
  cpu.writeData(address + 1, value >> 8); cpu.writeData(address, value & 255);
}

describe('actual Mega timer compare pads', () => {
  for (let timer = 0; timer < 6; timer++) {
    for (let channel = 0; channel < pads[timer].length; channel++) {
      it(`routes timer${timer} channel${channel} onto D${pads[timer][channel]} with raw edges`, () => {
        const sim = new AVRSimulator(new PinManager(), 'mega'); sim.loadHex(':00000001FF\n'); const cpu = (sim as any).cpu;
        const config = megaTimerConfigs[timer]; const gpio = pads[timer][channel];
        cpu.writeData(config.compPortA - 1, 255); cpu.writeData(config.compPortB - 1, 255);
        if (channel === 2) cpu.writeData(config.compPortC - 1, 255);
        sim.setExternalPinDrive(gpio, 'probe', null);
        const edges: number[] = []; const remove = sim.onResolvedPinVoltage(gpio, (voltage) => { if (voltage !== edges[edges.length - 1]) edges.push(voltage!); });
        const ocr = [config.OCRA, config.OCRB, config.OCRC][channel];
        if (config.bits === 16) write16(cpu, ocr, 64); else cpu.writeData(ocr, 64);
        cpu.writeData(config.TCCRA, (2 << (6 - channel * 2)) | (config.bits === 16 ? 1 : 3));
        cpu.writeData(config.TCCRB, config.bits === 16 ? 9 : 1);
        advance(cpu, 1500);
        expect(edges).toContain(0); expect(edges).toContain(5); expect(edges.length).toBeGreaterThan(6);
        remove(); sim.stop();
      });
    }
  }
  it.each([1, 3, 4, 5])('timer%i honors custom TOP, inverted polarity and reset', (timer) => {
    const sim = new AVRSimulator(new PinManager(), 'mega'); sim.loadHex(':00000001FF\n');
    const config = megaTimerConfigs[timer]; const gpio = pads[timer][1];
    const measure = (inverted: boolean) => {
      const cpu = (sim as any).cpu;
      cpu.writeData(config.compPortB - 1, 255); sim.setExternalPinDrive(gpio, 'probe', null);
      write16(cpu, config.ICR, 99); write16(cpu, config.OCRB, 25);
      cpu.writeData(config.TCCRA, (inverted ? 0x30 : 0x20) | 2); cpu.writeData(config.TCCRB, 0x19);
      advance(cpu, 300);
      let high = 0;
      for (let i = 0; i < 1000; i++) { advance(cpu, 1); if (sim.getResolvedPinVoltage(gpio) === 5) high++; }
      return high / 1000;
    };
    expect(measure(false)).toBeCloseTo(0.25, 2); sim.reset(); expect(measure(true)).toBeCloseTo(0.75, 2); sim.stop();
  });
  it.each([1, 3, 4, 5])('timer%i routes channel C interrupt to the Mega vector', (timer) => {
    const sim = new AVRSimulator(new PinManager(), 'mega'); sim.loadHex(':00000001FF\n'); const cpu = (sim as any).cpu; const config = megaTimerConfigs[timer];
    write16(cpu, config.OCRA, 19); write16(cpu, config.OCRC, 5); cpu.writeData(config.TCCRB, 9);
    advance(cpu, 7); expect(cpu.data[config.TIFR] & 8).toBe(8);
    cpu.writeData(config.TIMSK, 8); cpu.data[0x5f] = 0x80; cpu.tick();
    expect(cpu.pc).toBe(config.compCInterrupt); sim.stop();
  });
  it('channel C BOTTOM follows clock overflow rather than counter ordering or stopped TCNT writes', () => {
    const sim = new AVRSimulator(new PinManager(), 'mega'); sim.loadHex(':00000001FF\n'); const cpu = (sim as any).cpu; const config = megaTimerConfigs[4];
    const timer = (sim as any).peripherals[4]; cpu.writeData(config.compPortC - 1, 255);
    write16(cpu, config.ICR, 9); write16(cpu, config.OCRC, 3); cpu.writeData(config.TCCRA, 0x0a); cpu.writeData(config.TCCRB, 0x19);
    advance(cpu, 14); expect(sim.getPinMode(8)).toBe('output-low');
    const before = timer.debugTCNT; cpu.cycles += 20; timer.count(false);
    expect(timer.debugTCNT).toBe(before); expect(sim.getPinMode(8)).toBe('output-high');
    cpu.writeData(config.TCCRB, 0x18); advance(cpu, 1);
    write16(cpu, config.TCNT, 8); timer.count(false);
    cpu.writeData(config.TCCRA, 0x0e); expect(sim.getPinMode(8)).toBe('output-high');
    write16(cpu, config.TCNT, 1); timer.count(false);
    expect(sim.getPinMode(8)).toBe('output-high'); sim.stop();
  });
  it.each([0, 2, 8])('channel C flags obey W1C when TIFR receives %i', (value) => {
    const sim = new AVRSimulator(new PinManager(), 'mega'); sim.loadHex(':00000001FF\n'); const cpu = (sim as any).cpu; const config = megaTimerConfigs[4];
    write16(cpu, config.OCRA, 19); write16(cpu, config.OCRC, 5); cpu.writeData(config.TIMSK, 8); cpu.writeData(config.TCCRB, 9);
    advance(cpu, 7); expect(cpu.data[config.TIFR] & 8).toBe(8); cpu.writeData(config.TIFR, value);
    expect(cpu.data[config.TIFR] & 8).toBe(value === 8 ? 0 : 8);
    cpu.data[0x5f] = 0x80; cpu.tick(); expect(cpu.pc).toBe(value === 8 ? 0 : config.compCInterrupt); sim.stop();
  });
});
