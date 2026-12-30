import { describe, it, expect } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';

const EMPTY_HEX = ':020000040000FA\n:00000001FF\n';

describe('mega INT4/INT5 external pin events', () => {
  it('setPinState on D3 with INT5 armed does not throw', () => {
    const pm = new PinManager();
    const sim = new AVRSimulator(pm, 'mega');
    sim.loadHex(EMPTY_HEX);
    const cpu = (sim as any).cpu;

    // What attachInterrupt(digitalPinToInterrupt(3), fn, RISING) writes:
    cpu.data[0x6a] |= 0x3 << 2; // EICRB ISC5 = rising
    cpu.data[0x3d] |= 1 << 5;   // EIMSK INT5 enable

    expect(() => {
      sim.setPinState(3, true);  // PE5 rising edge
      for (let i = 0; i < 100; i++) sim.step();
      sim.setPinState(3, false);
      for (let i = 0; i < 100; i++) sim.step();
    }).not.toThrow();
  });

  it('D2 (INT4) same drill', () => {
    const pm = new PinManager();
    const sim = new AVRSimulator(pm, 'mega');
    sim.loadHex(EMPTY_HEX);
    const cpu = (sim as any).cpu;
    cpu.data[0x6a] |= 0x2;      // EICRB ISC4 = falling
    cpu.data[0x3d] |= 1 << 4;   // EIMSK INT4 enable
    expect(() => {
      sim.setPinState(2, false);
      for (let i = 0; i < 100; i++) sim.step();
    }).not.toThrow();
  });
});
