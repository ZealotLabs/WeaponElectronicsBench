// @vitest-environment jsdom
/**
 * USART0 receive buffer: two characters in the FIFO plus one in the shift
 * register, which is overrun (DOR) when the next frame starts while the FIFO
 * is still full.
 */
import { describe, expect, it } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';

const UCSR0A = 0xc0;
const UCSR0B = 0xc1;
const UBRR0L = 0xc4;
const UDR0 = 0xc6;

function setup() {
  const sim = new AVRSimulator(new PinManager(), 'uno');
  sim.loadHex(':00000001FF\n');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cpu = (sim as any).cpu;
  cpu.writeData(UBRR0L, 103);
  cpu.writeData(UCSR0B, 0x18);
  const tick = (ms: number) => {
    const target = cpu.cycles + ms * 16000;
    while (cpu.cycles < target) { cpu.cycles++; cpu.tick(); }
  };
  return { sim, cpu, tick };
}

describe('AVR USART0 receive buffer', () => {
  it('holds three unread characters: two in the FIFO and one in the shift register', () => {
    const { sim, cpu, tick } = setup();
    sim.serialWrite('ABC');
    tick(5);
    expect(cpu.data[UCSR0A] & 0x88).toBe(0x80);
    expect([cpu.readData(UDR0), cpu.readData(UDR0), cpu.readData(UDR0)]).toEqual([65, 66, 67]);
    expect(cpu.data[UCSR0A] & 0x80).toBe(0);
  });

  it('overruns the shift register when the next frame starts with the FIFO full', () => {
    const { sim, cpu, tick } = setup();
    sim.serialWrite('ABCD');
    tick(6);
    expect(cpu.data[UCSR0A] & 0x08).toBe(0x08);
    expect([cpu.readData(UDR0), cpu.readData(UDR0), cpu.readData(UDR0)]).toEqual([65, 66, 68]);
    expect(cpu.data[UCSR0A] & 0x88).toBe(0);
  });

  it('frees a FIFO level as soon as the sketch reads UDR0', () => {
    const { sim, cpu, tick } = setup();
    sim.serialWrite('ABCD');
    tick(1.5);
    expect(cpu.readData(UDR0)).toBe(65);
    tick(4);
    expect([cpu.readData(UDR0), cpu.readData(UDR0), cpu.readData(UDR0)]).toEqual([66, 67, 68]);
    expect(cpu.data[UCSR0A] & 0x08).toBe(0);
  });
});
