import { megaTimerConfigs, createMegaTimer } from './megaTimerConfigs';
import { resolvePinVoltage, validatePinDrive, type PinDrive } from './PhysicalPinDrives';
import {
  CPU,
  AVRTimer,
  timer0Config,
  timer1Config,
  timer2Config,
  AVRUSART,
  usart0Config,
  AVRIOPort,
  portAConfig,
  portBConfig,
  portCConfig,
  portDConfig,
  portEConfig,
  portFConfig,
  portGConfig,
  portHConfig,
  portJConfig,
  portKConfig,
  portLConfig,
  avrInstruction,
  AVRADC,
  adcConfig,
  AVRSPI,
  spiConfig,
  AVRTWI,
  twiConfig,
  ATtinyTimer1,
  attinyTimer1Config,
  AVREEPROM,
  EEPROMMemoryBackend,
  eepromConfig,
  PinState,
} from 'avr8js';
import type { AVRTimerConfig } from 'avr8js/dist/esm/peripherals/timer';
import type { ADCConfig, ADCMuxConfiguration } from 'avr8js/dist/esm/peripherals/adc';
import { ADCMuxInputType, ADCReference } from 'avr8js/dist/esm/peripherals/adc';
import { PinManager } from './PinManager';
import { hexToUint8Array } from '../utils/hexParser';
import { I2CBusManager, nullI2CMaster } from './I2CBusManager';
import type { I2CDevice } from './I2CBusManager';
import { attachUsiI2c } from './UsiI2cBridge';
import { FirmwareRejected, REJECTED } from './FirmwareRejected';
import { attachLocalPart, AVR_LOCAL_PARTS, pythonModelsLoaded, type LocalPart, type LocalPartPins } from './python/PythonModels';
import { modelDrivenInputs } from './modelDrivenInputs';

/**
 * A virtual SPI slave. `onTransfer` receives the byte the master shifted out
 * and returns the byte shifted back on MISO during that same transfer.
 */
export interface SpiDevice {
  csPin: number;
  onTransfer(byte: number): number;
}

/**
 * Electrical intent of a pin: what the MCU is doing with it right now, derived
 * from DDR + PORT. Parts that model a passive network (membrane keypad) need
 * this because a pin's PORT bit alone can't distinguish "driving HIGH" from
 * "input with pull-up" — the two behave completely differently when something
 * external shorts the pin.
 */
export type PinMode = 'output-low' | 'output-high' | 'input' | 'input-pullup';

/** Keeps parts (and their test mocks) from importing avr8js's PinState enum. */
function pinStateToMode(state: PinState): PinMode {
  if (state === PinState.Low) return 'output-low';
  if (state === PinState.High) return 'output-high';
  if (state === PinState.InputPullUp) return 'input-pullup';
  if (state === PinState.Input) return 'input';
  throw new Error(`unknown avr8js PinState: ${state}`);
}

/**
 * AVRSimulator - Emulates Arduino Uno (ATmega328p) using avr8js
 *
 * Features:
 * - CPU emulation at 16MHz
 * - Timer0/Timer1/Timer2 support (enables millis(), delay(), PWM)
 * - USART support (Serial)
 * - GPIO ports (PORTB, PORTC, PORTD)
 * - ADC support (analogRead())
 * - PWM monitoring via OCR register polling
 * - Pin state tracking via PinManager
 */

// OCR register addresses → Arduino pin mapping for PWM (ATmega328P / Uno / Nano).
// tccrAddr/comShift locate the channel's COM bits in TCCRnA: COM=0 means the
// timer is disconnected from the pin (digitalWrite / analogWrite(0) both clear
// it), so the effective duty is 0 regardless of the stale OCR value.
const PWM_PINS_UNO = [
  { ocrAddr: 0x47, pin: 6, label: 'OCR0A', tccrAddr: 0x44, comShift: 6 }, // Timer0A → D6
  { ocrAddr: 0x48, pin: 5, label: 'OCR0B', tccrAddr: 0x44, comShift: 4 }, // Timer0B → D5
  { ocrAddr: 0x88, pin: 9, label: 'OCR1AL', tccrAddr: 0x80, comShift: 6 }, // Timer1A low byte → D9
  { ocrAddr: 0x8a, pin: 10, label: 'OCR1BL', tccrAddr: 0x80, comShift: 4 }, // Timer1B low byte → D10
  { ocrAddr: 0xb3, pin: 11, label: 'OCR2A', tccrAddr: 0xb0, comShift: 6 }, // Timer2A → D11
  { ocrAddr: 0xb4, pin: 3, label: 'OCR2B', tccrAddr: 0xb0, comShift: 4 }, // Timer2B → D3
];

// OCR register addresses → Arduino Mega pin mapping for PWM (ATmega2560)
// Timers 0/1/2 same addresses; Timers 3/4/5 at higher addresses.
const PWM_PINS_MEGA = [
  { ocrAddr: 0x47, pin: 13, label: 'OCR0A', tccrAddr: 0x44, comShift: 6 }, // Timer0A → D13
  { ocrAddr: 0x48, pin: 4, label: 'OCR0B', tccrAddr: 0x44, comShift: 4 }, // Timer0B → D4
  { ocrAddr: 0x88, pin: 11, label: 'OCR1AL', tccrAddr: 0x80, comShift: 6 }, // Timer1A → D11
  { ocrAddr: 0x8a, pin: 12, label: 'OCR1BL', tccrAddr: 0x80, comShift: 4 }, // Timer1B → D12
  { ocrAddr: 0xb3, pin: 10, label: 'OCR2A', tccrAddr: 0xb0, comShift: 6 }, // Timer2A → D10
  { ocrAddr: 0xb4, pin: 9, label: 'OCR2B', tccrAddr: 0xb0, comShift: 4 }, // Timer2B → D9
  // Timer3 (0x80–0x8D, but OCR3A/B/C at 0x98/0x9A/0x9C)
  { ocrAddr: 0x98, pin: 5, label: 'OCR3AL', tccrAddr: 0x90, comShift: 6 }, // Timer3A → D5
  { ocrAddr: 0x9a, pin: 2, label: 'OCR3BL', tccrAddr: 0x90, comShift: 4 }, // Timer3B → D2
  { ocrAddr: 0x9c, pin: 3, label: 'OCR3CL', tccrAddr: 0x90, comShift: 2 }, // Timer3C → D3
  // Timer4 (OCR4A/B/C at 0xA8/0xAA/0xAC)
  { ocrAddr: 0xa8, pin: 6, label: 'OCR4AL', tccrAddr: 0xa0, comShift: 6 }, // Timer4A → D6
  { ocrAddr: 0xaa, pin: 7, label: 'OCR4BL', tccrAddr: 0xa0, comShift: 4 }, // Timer4B → D7
  { ocrAddr: 0xac, pin: 8, label: 'OCR4CL', tccrAddr: 0xa0, comShift: 2 }, // Timer4C → D8
  // Timer5 (OCR5A/B/C at 0x128/0x12A/0x12C — extended I/O)
  { ocrAddr: 0x128, pin: 46, label: 'OCR5AL', tccrAddr: 0x120, comShift: 6 }, // Timer5A → D46
  { ocrAddr: 0x12a, pin: 45, label: 'OCR5BL', tccrAddr: 0x120, comShift: 4 }, // Timer5B → D45
  { ocrAddr: 0x12c, pin: 44, label: 'OCR5CL', tccrAddr: 0x120, comShift: 2 }, // Timer5C → D44
];

/**
 * ATmega2560 port-bit → Arduino Mega pin mapping.
 * Index = bit position (0–7).  -1 = not exposed on the Arduino Mega header.
 */
const MEGA_PORT_BIT_MAP: Record<string, number[]> = {
  // PA0-PA7 → D22-D29
  PORTA: [22, 23, 24, 25, 26, 27, 28, 29],
  // PB0=D53(SS), PB1=D52(SCK), PB2=D51(MOSI), PB3=D50(MISO), PB4-PB7=D10-D13
  PORTB: [53, 52, 51, 50, 10, 11, 12, 13],
  // PC0-PC7 → D37, D36, D35, D34, D33, D32, D31, D30  (reversed)
  PORTC: [37, 36, 35, 34, 33, 32, 31, 30],
  // PD0=D21(SCL), PD1=D20(SDA), PD2=D19(RX1), PD3=D18(TX1), PD7=D38
  PORTD: [21, 20, 19, 18, -1, -1, -1, 38],
  // PE0=D0(RX0), PE1=D1(TX0), PE3=D5, PE4=D2, PE5=D3
  PORTE: [0, 1, -1, 5, 2, 3, -1, -1],
  // PF0-PF7 → A0-A7 (pin numbers 54-61)
  PORTF: [54, 55, 56, 57, 58, 59, 60, 61],
  // PG0=D41, PG1=D40, PG2=D39, PG5=D4
  PORTG: [41, 40, 39, -1, -1, 4, -1, -1],
  // PH0=D17(RX2), PH1=D16(TX2), PH3=D6, PH4=D7, PH5=D8, PH6=D9
  PORTH: [17, 16, -1, 6, 7, 8, 9, -1],
  // PJ0=D15(RX3), PJ1=D14(TX3)
  PORTJ: [15, 14, -1, -1, -1, -1, -1, -1],
  // PK0-PK7 → A8-A15 (pin numbers 62-69)
  PORTK: [62, 63, 64, 65, 66, 67, 68, 69],
  // PL0=D49, PL1=D48, PL2=D47, PL3=D46, PL4=D45, PL5=D44, PL6=D43, PL7=D42
  PORTL: [49, 48, 47, 46, 45, 44, 43, 42],
};

/**
 * Reverse of MEGA_PORT_BIT_MAP: Arduino Mega pin → { portName, bit }.
 * Pre-built for fast setPinState() lookups.
 */
const MEGA_PIN_TO_PORT = (() => {
  const map: Record<number, { portName: string; bit: number; port?: AVRIOPort }> = {};
  for (const [portName, pins] of Object.entries(MEGA_PORT_BIT_MAP)) {
    pins.forEach((pin, bit) => {
      if (pin >= 0) map[pin] = { portName, bit };
    });
  }
  return map;
})();

/**
 * Uno / Nano port-bit → Arduino pin maps. The legacy PORT listeners express
 * this as a numeric offset per port; the pin-mode dispatch needs an explicit
 * per-bit table because PORTB/PORTC only expose 6 of their 8 bits.
 */
const UNO_PIN_MAPS: Record<string, number[]> = {
  PORTB: [8, 9, 10, 11, 12, 13, -1, -1],
  PORTC: [14, 15, 16, 17, 18, 19, -1, -1],
  PORTD: [0, 1, 2, 3, 4, 5, 6, 7],
};

/** ATtiny85 PORTB bit → pin (PB0–PB5 are pins 0–5; PB6/PB7 don't exist). */
const TINY85_PIN_MAP = [0, 1, 2, 3, 4, 5, -1, -1];

/**
 * DDR register addresses, used to tell an OUTPUT pin from an INPUT_PULLUP one
 * (see PinManager.updatePort's ddrMask param).
 */
const UNO_DDR_ADDRS: Record<string, number> = { PORTB: 0x24, PORTC: 0x27, PORTD: 0x2a };
const TINY85_DDR_ADDR = 0x37;
const MEGA_DDR_ADDRS: Record<string, number> = {
  PORTA: 0x21, PORTB: 0x24, PORTC: 0x27, PORTD: 0x2a,
  PORTE: 0x2d, PORTF: 0x30, PORTG: 0x33, PORTH: 0x101,
  PORTJ: 0x104, PORTK: 0x107, PORTL: 0x10a,
};

// OCR register addresses → ATtiny85 pin mapping for PWM
// Timer0: OC0A→PB0, OC0B→PB1. ATtiny85 OCR0A = I/O 0x09 → data 0x49,
//         OCR0B = I/O 0x08 → data 0x48 (verified vs the ATTinyCore
//         analogWrite disassembly: `out 0x29,OCR0A` / `out 0x28,OCR0B`).
//         The old 0x56/0x5C values were WRONG — they point at PINB (0x56)
//         and EECR (0x5C), so analogWrite() duty was never read and PWM
//         examples (e.g. attiny85-pwm-fade) showed no fade.
// Timer1: OC1A→PB1, OC1B→PB4 (ATtinyTimer1 OCR regs from attinyTimer1Config)
const PWM_PINS_TINY85 = [
  { ocrAddr: 0x49, pin: 0, label: 'OCR0A' }, // Timer0A → PB0
  { ocrAddr: 0x48, pin: 1, label: 'OCR0B' }, // Timer0B → PB1
  { ocrAddr: 0x4e, pin: 1, label: 'OCR1A' }, // Timer1A → PB1 (attinyTimer1Config.OCR1A)
  { ocrAddr: 0x4b, pin: 4, label: 'OCR1B' }, // Timer1B → PB4 (attinyTimer1Config.OCR1B)
];

/**
 * ATtiny85 PORTB config — registers are at different addresses than ATmega328P.
 * ATtiny85: PINB=0x36, DDRB=0x37, PORTB=0x38  (vs ATmega: 0x23/0x24/0x25)
 */
const attiny85PortBConfig = {
  PIN: 0x36,
  DDR: 0x37,
  PORT: 0x38,
  externalInterrupts: [] as never[],
};

/**
 * ATtiny85 Timer0 config — Arduino `millis()` / `delay()` rely on the
 * TIMER0_OVF interrupt to tick the millisecond counter. avr8js's generic
 * `AVRTimer` is fully data-driven, so we just supply ATtiny85's register
 * addresses (different from the ATmega328P defaults in `timer0Config`)
 * and the right interrupt vector offsets.
 *
 * Refs: <avr/iotnx5.h> for register addresses; ATtiny25/45/85 datasheet
 * (Atmel-2586) for vector indices.
 *   _VECTOR(5)  → TIMER0_OVF   → word 0x0A
 *   _VECTOR(10) → TIMER0_COMPA → word 0x14
 *   _VECTOR(11) → TIMER0_COMPB → word 0x16
 */
/**
 * ATtiny85 ADC config — required because the chip's ADC registers live at
 * completely different memory addresses than the ATmega328P defaults that
 * avr8js's `adcConfig` ships with. Without this, `analogRead()` writes
 * ADSC at ATtiny85's ADCSRA (0x26) and polls forever because avr8js is
 * listening at 0x7A instead.
 *
 * Refs: <avr/iotnx5.h>; ATtiny25/45/85 datasheet (Atmel-2586) sec. 17.
 *   ADMUX  = 0x07 (I/O) -> 0x27 (mem)
 *   ADCSRA = 0x06       -> 0x26
 *   ADCSRB = 0x03       -> 0x23
 *   ADCL   = 0x04       -> 0x24
 *   ADCH   = 0x05       -> 0x25
 *   DIDR0  = 0x14       -> 0x34
 *   ADC_vect = _VECTOR(8) -> word 0x10
 *
 * MUX field is 4 bits (bits 3:0). Single-ended channels 0..3 = PB5/PB2/PB4/PB3.
 * Reference bits REFS1:REFS0 at ADMUX[7:6] select VCC/AREF/Internal1V1 by default;
 * full REFS2 extension lives at ADMUX[4] but the avr8js helper checks bit 3,
 * so the rare 2.56 V internal reference is currently unsupported — every
 * default-ref sketch (`analogReference(DEFAULT)`) works fine.
 */
const attiny85AdcChannels: ADCMuxConfiguration = {
  0: { type: ADCMuxInputType.SingleEnded, channel: 0 }, // PB5
  1: { type: ADCMuxInputType.SingleEnded, channel: 1 }, // PB2
  2: { type: ADCMuxInputType.SingleEnded, channel: 2 }, // PB4
  3: { type: ADCMuxInputType.SingleEnded, channel: 3 }, // PB3
  12: { type: ADCMuxInputType.Constant, voltage: 1.1 }, // VBG
  13: { type: ADCMuxInputType.Constant, voltage: 0 }, // GND
  15: { type: ADCMuxInputType.Temperature },
};

const attiny85AdcConfig: ADCConfig = {
  ADMUX: 0x27,
  ADCSRA: 0x26,
  ADCSRB: 0x23,
  ADCL: 0x24,
  ADCH: 0x25,
  DIDR0: 0x34,
  // ATtiny85 vectors are 1-word RJMP (vs ATmega328P's 2-word JMP) so the
  // avr8js "address" field is the raw vector index, not vector*2.
  adcInterrupt: 0x08, // _VECTOR(8) ADC_vect
  numChannels: 4,
  muxInputMask: 0xf,
  muxChannels: attiny85AdcChannels,
  adcReferences: [
    ADCReference.AVCC,        // 00 = VCC
    ADCReference.AREF,        // 01 = external AREF (PB0)
    ADCReference.Internal1V1, // 10 = internal 1.1 V
    ADCReference.Reserved,    // 11 = reserved
  ],
};

/**
 * ATmega2560 ADC config — the registers sit at the same addresses as the
 * ATmega328P; the MUX decoding, reference table and vector differ.
 *
 * MUX5:0 is ADCSRB bit 3 plus ADMUX bits 4:0; avr8js ORs MUX5 in as 0x20
 * before masking with `muxInputMask`, so 0x3f keeps all six bits:
 *   0x00-0x07  ADC0-7 on PORTF (A0-A7)
 *   0x1E       1.1 V bandgap
 *   0x1F       GND
 *   0x20-0x27  ADC8-15 on PORTK (A8-A15)
 * The other codes are differential/gain inputs or reserved, and the chip has
 * no temperature sensor. avr8js reads an unlisted code as 0 V, so the table
 * throws instead when a conversion looks one up.
 *
 * REFS1:0: 00 AREF, 01 AVCC, 10 internal 1.1 V, 11 internal 2.56 V.
 * ADC_vect is _VECTOR(29), word address 0x3A.
 *
 * Ref: ATmega2560 datasheet sec. 26.8 (ADMUX REFS1:0 and MUX5:0 tables).
 */
const atmega2560AdcChannelTable: ADCMuxConfiguration = {
  ...Object.fromEntries(
    Array.from({ length: 8 }, (_, ch) => [ch, { type: ADCMuxInputType.SingleEnded, channel: ch }]),
  ),
  0x1e: { type: ADCMuxInputType.Constant, voltage: 1.1 },
  0x1f: { type: ADCMuxInputType.Constant, voltage: 0 },
  ...Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [
      0x20 | i,
      { type: ADCMuxInputType.SingleEnded, channel: 8 + i },
    ]),
  ),
};

const atmega2560AdcChannels: ADCMuxConfiguration = new Proxy(atmega2560AdcChannelTable, {
  get(table, key) {
    if (typeof key === 'string' && /^\d+$/.test(key) && !(key in table)) {
      throw new Error(`ATmega2560 ADC: MUX5:0 = 0x${Number(key).toString(16)} is not supported`);
    }
    return Reflect.get(table, key);
  },
});

const atmega2560AdcConfig: ADCConfig = {
  ...adcConfig,
  adcInterrupt: 0x3a,
  numChannels: 16,
  muxInputMask: 0x3f,
  muxChannels: atmega2560AdcChannels,
  adcReferences: [
    ADCReference.AREF,
    ADCReference.AVCC,
    ADCReference.Internal1V1,
    ADCReference.Internal2V56,
  ],
};

/**
 * ADIF is cleared by writing one to it, and writing zero leaves it. avr8js
 * stores the written bit instead, so `ADCSRA |= _BV(ADIF)` would leave the
 * flag set. Same ADCSRA layout on the ATmega328P, ATmega2560 and ATtiny85.
 */
function clearAdifByWritingOne(cpu: CPU, adc: AVRADC, ADCSRA: number): void {
  const ADIF = 0x10;
  const avr8jsHook = cpu.writeHooks[ADCSRA];
  cpu.writeHooks[ADCSRA] = (value, oldValue, addr, mask) => {
    cpu.clearInterruptByFlag(adc.ADC, value);
    avr8jsHook((value & ~ADIF) | (cpu.data[ADCSRA] & ADIF), oldValue, addr, mask);
    return true;
  };
}

// ATtiny85 EEPROM register map. avr8js's default eepromConfig targets the
// ATmega328P (EECR 0x3F …); the ATtiny85 keeps the same EECR bit layout but
// at different data-space addresses (I/O addr + 0x20, e.g. EECR I/O 0x1C →
// 0x3C). Vectors are 1-word RJMP so the ready-interrupt is the raw index
// (_VECTOR(6) EE_RDY). The Arduino EEPROM library polls EEPE rather than
// using the interrupt, so only the register addresses matter in practice.
const attiny85EepromConfig: typeof eepromConfig = {
  eepromReadyInterrupt: 0x06,
  EECR: 0x3c,
  EEDR: 0x3d,
  EEARL: 0x3e,
  EEARH: 0x3f,
  eraseCycles: 28800,
  writeCycles: 28800,
};

const attiny85Timer0Config: AVRTimerConfig = {
  bits: 8,
  captureInterrupt: 0,
  // ATtiny85 vectors are 1-word RJMP (vs ATmega328P's 2-word JMP) so the
  // avr8js "address" field is the raw vector index, not vector*2.
  compAInterrupt: 0x0a, // _VECTOR(10) TIMER0_COMPA_vect
  compBInterrupt: 0x0b, // _VECTOR(11) TIMER0_COMPB_vect
  compCInterrupt: 0,
  ovfInterrupt: 0x05, // _VECTOR(5)  TIMER0_OVF_vect
  TIFR: 0x58,
  // ATtiny85 Timer0 data-space addresses (I/O + 0x20), verified against the
  // ATTinyCore disassembly: TCCR0A `out 0x2a`→0x4A, OCR0A `out 0x29`→0x49,
  // OCR0B `out 0x28`→0x48. The old 0x4f/0x56/0x5c were wrong (TCNT1/PINB/EECR)
  // which broke analogWrite()/PWM on the ATtiny85.
  OCRA: 0x49,
  OCRB: 0x48,
  OCRC: 0,
  ICR: 0,
  TCNT: 0x52,
  TCCRA: 0x4a,
  TCCRB: 0x53,
  TCCRC: 0,
  TIMSK: 0x59,
  TOV: 0b00000010,
  OCFA: 0b00010000,
  OCFB: 0b00001000,
  OCFC: 0,
  TOIE: 0b00000010,
  OCIEA: 0b00010000,
  OCIEB: 0b00001000,
  OCIEC: 0,
  compPortA: 0x38,
  compPinA: 0,
  compPortB: 0x38,
  compPinB: 1,
  compPortC: 0,
  compPinC: 0,
  externalClockPort: 0x36,
  externalClockPin: 2,
  dividers: { 0: 0, 1: 1, 2: 8, 3: 64, 4: 256, 5: 1024, 6: 0, 7: 0 },
};

/**
 * ATmega2560 external interrupts INT4/INT5 on PE4/PE5 (Arduino Mega D2/D3) —
 * avr8js's portEConfig ships with an empty externalInterrupts list, so
 * attachInterrupt() on those pins would never fire. ISC bits live in EICRB
 * (0x6A); EIMSK/EIFR bits 4/5; vectors 5/6 → word addresses 10/12.
 */
const MEGA_INT4 = { EICR: 0x6a, EIMSK: 0x3d, EIFR: 0x3c, index: 4, iscOffset: 0, interrupt: 10 };
const MEGA_INT5 = { EICR: 0x6a, EIMSK: 0x3d, EIFR: 0x3c, index: 5, iscOffset: 2, interrupt: 12 };
const megaPortEConfig = {
  ...portEConfig,
  externalInterrupts: [null, null, null, null, MEGA_INT4, MEGA_INT5, null, null],
};

/**
 * ATmega2560 USART1 (Serial1, RX1 = D19/PD2, TX1 = D18/PD3). avr8js only
 * ships usart0Config; the register block and vectors come from the datasheet:
 * UCSR1A..UDR1 at 0xC8–0xCE, vectors _VECTOR(36..38) → word addresses
 * 0x48 / 0x4A / 0x4C.
 */
const megaUsart1Config = {
  rxCompleteInterrupt: 0x48,
  dataRegisterEmptyInterrupt: 0x4a,
  txCompleteInterrupt: 0x4c,
  UCSRA: 0xc8,
  UCSRB: 0xc9,
  UCSRC: 0xca,
  UBRRL: 0xcc,
  UBRRH: 0xcd,
  UDR: 0xce,
};

/** Ordered list of Mega ports with their avr8js configs */
const MEGA_PORT_CONFIGS = [
  { name: 'PORTA', config: portAConfig },
  { name: 'PORTB', config: portBConfig },
  { name: 'PORTC', config: portCConfig },
  { name: 'PORTD', config: portDConfig },
  { name: 'PORTE', config: megaPortEConfig },
  { name: 'PORTF', config: portFConfig },
  { name: 'PORTG', config: portGConfig },
  { name: 'PORTH', config: portHConfig },
  { name: 'PORTJ', config: portJConfig },
  { name: 'PORTK', config: portKConfig },
  { name: 'PORTL', config: portLConfig },
];

export class AVRSimulator {
  // Digital input pins are driven from the SPICE solve
  // (connectDigitalInputsToMcu) for nets backed by a real source/element, so
  // `digitalRead()` reflects the real wiring (a pin wired to 5V reads HIGH, a
  // button to 5V reads HIGH when pressed) instead of a hardcoded part seed.
  // The connector skips floating nets, so event-driven parts with no SPICE
  // model (rotary encoder, keypad, dialer, dip-switch, stepper) keep driving
  // their pins via the part layer. Input-control parts (button / slide-switch)
  // check this flag and skip their direct seed — see BasicParts.spiceDriven().
  readonly spiceDrivenInputs = true;
  private cpu: CPU | null = null;
  /** Peripherals kept alive by reference so GC doesn't collect their CPU hooks */
  private peripherals: unknown[] = [];
  /**
   * Pending RX bytes waiting to be fed to the USART. avr8js's writeByte
   * rejects (returns false, drops the byte) whenever rxBusyValue is set
   * — and rxBusyValue stays set for `cyclesPerChar` after each call.
   * A naive `for c of text: usart.writeByte(c)` loop therefore only
   * delivers the first character. We buffer the rest here and drain
   * one byte at a time on each frame's tick.
   */
  private serialRxQueue: number[] = [];
  private portB: AVRIOPort | null = null;
  private portC: AVRIOPort | null = null;
  private portD: AVRIOPort | null = null;
  /** Extra ports used by the Mega (A, E–L); keyed by port name */
  private megaPorts: Map<string, AVRIOPort> = new Map();
  private megaPortValues: Map<string, number> = new Map();
  private adc: AVRADC | null = null;
  public spi: AVRSPI | null = null;
  /**
   * Virtual SPI slaves, keyed by their chip-select Arduino pin. Held outside
   * the peripheral objects so registrations survive a firmware reload, the
   * same way `i2cBus` does.
   */
  private spiDevices: Map<number, SpiDevice> = new Map();
  public usart: AVRUSART | null = null;
  /** USART1 (Serial1) — Mega only: RX1 = pin 19 (PD2), TX1 = pin 18 (PD3). */
  public usart1: AVRUSART | null = null;
  public twi: AVRTWI | null = null;
  // EEPROM peripheral + its backing store. The backend (the actual cells) is
  // created once and reused across firmware reloads and resets so written
  // values persist between boots, like real hardware (GitHub issue #203).
  private eeprom: AVREEPROM | null = null;
  private eepromBackend: EEPROMMemoryBackend | null = null;
  public i2cBus!: I2CBusManager;
  private program: Uint16Array | null = null;
  private running = false;
  private animationFrame: number | null = null;
  /**
   * Cycle ceiling for the run loop; null = free-run. Set by runToCycle() and
   * kept once reached — the loop parks (0 instructions/frame) until a later
   * runToCycle raises it. Cleared by stop().
   */
  private pauseAtCycle: number | null = null;
  /** Pending holdUntil() calls; the run loop executes nothing while > 0. */
  private holds = 0;
  /** Instructions left in the current frame; a hold resumes them on release. */
  private frameBudget = 0;
  private pauseWaiters: Array<{
    target: number;
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];
  public pinManager: PinManager;
  private speed = 1.0;
  /** 'uno' for ATmega328P boards (Uno, Nano); 'mega' for ATmega2560; 'tiny85' for ATtiny85 */
  readonly boardVariant: 'uno' | 'mega' | 'tiny85';

  /** Cycle-accurate pin change queue — used by timing-sensitive peripherals (e.g. DHT22). */
  private scheduledPinChanges: Array<{ cycle: number; pin: number; state: boolean }> = [];

  /**
   * onPinModeChange subscribers, keyed by Arduino pin. Held on the simulator
   * rather than on the port objects so registrations survive reset()/loadHex(),
   * which rebuild every AVRIOPort. (onLineChange stores its callbacks on the
   * port itself and therefore silently loses them on reload — a latent bug for
   * the DS18B20 part, out of scope here.)
   */
  private cpuResetListeners = new Set<() => void>();

  /** onLineChange subscribers per port bit; see onLineChange. */
  private lineListeners = new WeakMap<AVRIOPort, Array<Set<(state: boolean) => void>>>();

  onCpuReset(callback: () => void): () => void {
    this.cpuResetListeners.add(callback);
    return () => { this.cpuResetListeners.delete(callback); };
  }

  private externalPinDrives = new Map<number, Map<string, PinDrive | null>>();
  private externalPinListeners = new Map<number, Set<(voltage: number | null) => void>>();

  private pinModeListeners: Map<number, Set<(mode: PinMode) => void>> = new Map();

  /** Serial output buffer — subscribers receive each byte or line */
  public onSerialData: ((char: string) => void) | null = null;
  /** Fires whenever the sketch changes Serial baud rate (Serial.begin) */
  public onBaudRateChange: ((baudRate: number) => void) | null = null;
  /**
   * Fires for every digital pin transition with a millisecond timestamp
   * derived from the CPU cycle counter (cycles / CPU_HZ * 1000).
   * Used by the oscilloscope / logic analyzer.
   */
  public onPinChangeWithTime: ((pin: number, state: boolean, timeMs: number) => void) | null = null;
  /**
   * Fires for every byte the sketch transmits on USART1 (Serial1.print).
   * Consumed by UART peripheral parts wired to the Mega's TX1 pin (18),
   * e.g. the PA1616S GPS module. Held on the simulator (not the AVRUSART)
   * so the registration survives loadHex()/reset() rebuilding the USART.
   */
  public onSerial1Transmit: ((byte: number) => void) | null = null;
  /** Fires after the sketch reads USART1's UDR (Serial1's RX interrupt). */
  public onSerial1Read: (() => void) | null = null;
  private lastPortBValue = 0;
  private lastPortCValue = 0;
  private lastPortDValue = 0;
  private lastPwmDuties: number[] = [];
  /**
   * Last known TXEN bit value, used to detect 0→1 transitions and seed the
   * TX pin baseline at idle HIGH the moment the firmware enables the USART.
   * Without this seed the oscilloscope shows a floating/LOW baseline until
   * the first byte transmits, which doesn't match real hardware.
   */
  private lastTxEnable = false;

  constructor(pinManager: PinManager, boardVariant: 'uno' | 'mega' | 'tiny85' = 'uno') {
    this.pinManager = pinManager;
    this.boardVariant = boardVariant;
    // Create the bus up-front with a placeholder master so that
    // Interconnect can install cross-board bridges and parts can
    // register devices BEFORE the firmware loads.  The real AVRTWI
    // takes over via `i2cBus.attachMaster(twi)` inside loadHex.
    this.i2cBus = new I2CBusManager(nullI2CMaster());
  }

  private get pwmPins() {
    if (this.boardVariant === 'mega') return PWM_PINS_MEGA;
    if (this.boardVariant === 'tiny85') return PWM_PINS_TINY85;
    return PWM_PINS_UNO;
  }

  /**
   * Wire avr8js's EEPROM peripheral to the freshly-built CPU. Called after
   * every CPU (re)construction. The backend (the actual cells) is created
   * once per simulator instance and reused, so a value written in one run is
   * still there on the next boot — matching real hardware, where re-flashing
   * a sketch leaves EEPROM intact (GitHub issue #203). Without this peripheral
   * the Arduino EEPROM library's `while (EECR & (1<<EEPE))` write-completion
   * poll never exits and the sketch hangs on the first EEPROM access.
   */
  private attachEeprom(): void {
    const cpu = this.cpu;
    if (!cpu) return;
    const size =
      this.boardVariant === 'mega' ? 4096 : this.boardVariant === 'tiny85' ? 512 : 1024;
    const backend = this.eepromBackend ?? new EEPROMMemoryBackend(size);
    this.eepromBackend = backend;
    const config = this.boardVariant === 'tiny85' ? attiny85EepromConfig : eepromConfig;
    this.eeprom = new AVREEPROM(cpu, backend, config);
  }

  /**
   * Load compiled hex file into simulator
   */
  loadHex(hexContent: string): void {
    console.log('Loading HEX file...');

    const bytes = hexToUint8Array(hexContent);

    // ATmega328P: 32 KB = 16 384 words.  ATmega2560: 256 KB = 131 072 words.
    // ATtiny85: 8 KB = 4 096 words, 512 bytes SRAM.
    const progWords =
      this.boardVariant === 'mega' ? 131072 : this.boardVariant === 'tiny85' ? 4096 : 16384;

    this.program = new Uint16Array(progWords);
    for (let i = 0; i < bytes.length; i += 2) {
      this.program[i >> 1] = (bytes[i] || 0) | ((bytes[i + 1] || 0) << 8);
    }

    console.log(`Loaded ${bytes.length} bytes into program memory`);

    this.buildCpu(this.program);

    const boardName =
      this.boardVariant === 'mega'
        ? 'ATmega2560'
        : this.boardVariant === 'tiny85'
          ? 'ATtiny85'
          : 'ATmega328P';
    console.log(`AVR CPU initialized (${boardName}, ${this.peripherals.length} peripherals)`);
  }

  /**
   * Build a fresh CPU and the board's peripherals around `program`. Both
   * loadHex() and reset() go through here, so a reset rebuilds exactly what
   * a load does.
   */
  private buildCpu(program: Uint16Array): void {
    // ATmega2560 data space: 0x0000–0x21FF = 8704 bytes total.
    // avr8js: data.length = sramBytes + registerSpace (0x100 = 256).
    // So sramBytes must be >= 8704 − 256 = 8448 to fit RAMEND=0x21FF on the stack.
    // ATmega328P RAMEND = 0x08FF; default 8192 is already a safe over-alloc.
    // ATtiny85 RAMEND = 0x025F; 512 bytes SRAM.
    const sramBytes =
      this.boardVariant === 'mega' ? 8448 : this.boardVariant === 'tiny85' ? 512 : 8192;

    this.cpu = new CPU(program, sramBytes);

    if (this.boardVariant === 'tiny85') {
      // ATtiny85: PORTB only (PB0-PB5). Timer0 powers millis()/delay() in
      // ATTinyCore via TIMER0_OVF. Timer1 is the high-speed 8-bit PWM
      // timer (PLL clock). No hardware USART on this chip.
      //
      // Known limitation (task #116): the Timer0 OVF interrupt does fire at
      // the correct cadence (1.024 ms simulated, verified via debug
      // instrumentation), but real ATTinyCore-compiled `delay()` does not
      // observably advance — the LED stays stuck either HIGH or LOW
      // depending on which phase the firmware was in when the first OVF
      // hit. Likely a subtle interaction between the avr8js clearInterrupt
      // semantics (only clears the pending queue entry, leaves TIFR bit
      // set) and ATTinyCore's ISR relying on hardware auto-clear of TOV0.
      // Workaround attempts (manual TIFR clear after ISR entry) did not
      // change the visible behavior. Needs a deeper avr8js dive.
      this.portB = new AVRIOPort(this.cpu, attiny85PortBConfig as typeof portBConfig);
      this.adc = new AVRADC(this.cpu, attiny85AdcConfig);
      clearAdifByWritingOne(this.cpu, this.adc, attiny85AdcConfig.ADCSRA);
      this.peripherals = [
        new AVRTimer(this.cpu, attiny85Timer0Config),
        new ATtinyTimer1(this.cpu, attinyTimer1Config),
      ];
      // ATtiny85 has no hardware USART.
      this.usart = null;
      this.usart1 = null;
      // The ATtiny85 also has no hardware TWI: TinyWireM / Tiny4kOLED drive I2C
      // through the USI peripheral on PB0 (SDA) / PB2 (SCL). Bridge that onto the
      // shared I2C bus so devices (SSD1306 OLED, etc.) receive data.
      this.peripherals.push(attachUsiI2c(this.cpu, this.portB, this.i2cBus));
    } else {
      // ATmega2560 has more vectors before the timers/USART (8 external INTs, etc.),
      // so the interrupt WORD addresses differ from ATmega328P.
      //
      // avr8js config values are WORD addresses = _VECTOR(N) * 2
      // (each JMP vector = 4 bytes = 2 words; cpu.pc * 2 == byte address).
      //
      // ATmega2560 word addresses (_VECTOR(N) → N * 2):
      //   TIMER2_COMPA=_V(13)→0x1A  TIMER2_COMPB=_V(14)→0x1C  TIMER2_OVF=_V(15)→0x1E
      //   TIMER1_CAPT=_V(16)→0x20   TIMER1_COMPA=_V(17)→0x22  TIMER1_COMPB=_V(18)→0x24
      //   TIMER1_COMPC=_V(19)→0x26  TIMER1_OVF=_V(20)→0x28
      //   TIMER0_COMPA=_V(21)→0x2A  TIMER0_COMPB=_V(22)→0x2C  TIMER0_OVF=_V(23)→0x2E
      //   SPI_STC=_V(24)→0x30       USART0_RX=_V(25)→0x32
      //   USART0_UDRE=_V(26)→0x34   USART0_TX=_V(27)→0x36
      //   TWI=_V(39)→0x4E
      const isMega = this.boardVariant === 'mega';
      const activeUsart0Config = isMega
        ? {
            ...usart0Config,
            rxCompleteInterrupt: 0x32,
            dataRegisterEmptyInterrupt: 0x34,
            txCompleteInterrupt: 0x36,
          }
        : usart0Config;
      const activeSpiConfig = isMega ? { ...spiConfig, spiInterrupt: 0x30 } : spiConfig;
      const activeTwiConfig = isMega ? { ...twiConfig, twiInterrupt: 0x4e } : twiConfig;

      this.spi = new AVRSPI(this.cpu, activeSpiConfig, 16000000);
      this.spi.onByte = (value) => {
        this.spi!.completeTransfer(this.handleSpiByte(value));
      };

      this.usart = new AVRUSART(this.cpu, activeUsart0Config, 16000000);
      (this.usart as unknown as { UDRE: { constant: boolean } }).UDRE.constant = true;
      this.usart.onByteTransmit = (value: number) => {
        if (this.onSerialData) this.onSerialData(String.fromCharCode(value));
        // Synthesize the UART frame on PD1 so the oscilloscope sees a real
        // waveform during Serial.print. See emitUartTxFrame() for details.
        this.emitUartTxFrame(value);
      };
      this.usart.onRxComplete = () => this.drainSerialRxQueue();
      this.installUsartReceiveBuffer(this.usart, activeUsart0Config);
      this.usart.onConfigurationChange = () => {
        if (this.onBaudRateChange && this.usart) this.onBaudRateChange(this.usart.baudRate);
        // Seed idle HIGH on the TX pin the first time TXEN flips on.
        this.handleUartConfigChange();
      };

      this.usart1 = isMega ? this.buildUsart1() : null;

      this.twi = new AVRTWI(this.cpu, activeTwiConfig, 16000000);
      // Attach the real AVRTWI to the bus created in the constructor;
      // any devices already registered + bridges already installed are
      // preserved across firmware (re)loads.
      this.i2cBus.attachMaster(this.twi);

      this.peripherals = [
        ...(isMega
          ? megaTimerConfigs.map((config) => createMegaTimer(this.cpu!, config))
          : [timer0Config, timer1Config, timer2Config].map((config) => new AVRTimer(this.cpu!, config))),
        this.usart,
        this.spi,
        this.twi,
      ];
      if (this.usart1) this.peripherals.push(this.usart1);

      this.adc = new AVRADC(this.cpu, isMega ? atmega2560AdcConfig : adcConfig);
      clearAdifByWritingOne(this.cpu, this.adc, adcConfig.ADCSRA);

      // ── GPIO ports ──────────────────────────────────────────────────────
      this.portB = new AVRIOPort(this.cpu, portBConfig);
      this.portC = new AVRIOPort(this.cpu, portCConfig);
      this.portD = new AVRIOPort(this.cpu, portDConfig);

      if (this.boardVariant === 'mega') {
        this.megaPorts.clear();
        this.megaPortValues.clear();
        for (const { name, config } of MEGA_PORT_CONFIGS) {
          this.megaPorts.set(name, new AVRIOPort(this.cpu, config));
          this.megaPortValues.set(name, 0);
        }
      }
    }

    this.attachEeprom();

    this.lastPortBValue = 0;
    this.lastPortCValue = 0;
    this.lastPortDValue = 0;
    this.lastPwmDuties = new Array(this.pwmPins.length).fill(0);

    this.setupPinHooks();
    for (const callback of this.cpuResetListeners) callback();
  }

  /**
   * avr8js keeps one received character (rxByte) and overwrites it when the
   * next frame completes. The ATmega USART receiver holds two characters in
   * its FIFO plus one in the shift register; that one is lost (DOR) when the
   * next frame starts while the FIFO is still full. Wraps the completion
   * (writeByte) and the UDR read to model that buffer.
   */
  private installUsartReceiveBuffer(usart: AVRUSART, config: { UCSRA: number; UDR: number }): void {
    const cpu = this.cpu!;
    const RXC = 0x80;
    const DOR = 0x08;
    const internals = usart as unknown as { rxByte: number; RXC: Parameters<CPU['setInterruptFlag']>[0] };
    let second: number | null = null;
    let shift: number | null = null;
    const writeByte = usart.writeByte.bind(usart);
    usart.writeByte = (value: number, immediate = false) => {
      if (!immediate) {
        const started = writeByte(value);
        if (started && shift !== null) {
          shift = null;
          cpu.data[config.UCSRA] |= DOR;
        }
        return started;
      }
      if ((cpu.data[config.UCSRA] & RXC) === 0 || !usart.rxEnable) return writeByte(value, true);
      if (second === null) second = value;
      else shift = value;
      usart.onRxComplete?.();
      return undefined;
    };
    const readUdr = cpu.readHooks[config.UDR];
    cpu.readHooks[config.UDR] = (address) => {
      const value = readUdr(address);
      cpu.data[config.UCSRA] &= ~DOR;
      if (second !== null) {
        internals.rxByte = second;
        second = shift;
        shift = null;
        cpu.setInterruptFlag(internals.RXC);
      }
      return value;
    };
  }

  /**
   * Expose ADC instance so components (potentiometer, etc.) can inject voltages
   */
  getADC(): AVRADC | null {
    return this.adc;
  }

  /**
   * Whether loadHex() has run and the CPU (with its peripherals, including
   * USART1 on the Mega) exists. Parts attached at component-mount time —
   * before any hex is loaded — check this and stay inert until the
   * hexEpoch re-attach.
   */
  get cpuInitialized(): boolean {
    return this.cpu !== null;
  }

  /** Returns the CPU clock frequency in Hz (16 MHz for AVR). */
  getClockHz(): number {
    return 16_000_000;
  }

  /**
   * Returns the current CPU cycle count.
   * Used by timing-sensitive peripherals to schedule future pin changes.
   */
  getCurrentCycles(): number {
    return this.cpu?.cycles ?? 0;
  }

  /**
   * Schedule a pin state change at a specific future CPU cycle count.
   * The change fires between AVR instructions, enabling cycle-accurate protocol simulation.
   * Used by DHT22 and other timing-sensitive single-wire peripherals.
   */
  schedulePinChange(pin: number, state: boolean, atCycle: number): void {
    // Callers are expected to push entries in ascending cycle order.
    // Insert at the correct position to maintain sort (linear scan from end, O(1) for ordered pushes).
    let i = this.scheduledPinChanges.length;
    while (i > 0 && this.scheduledPinChanges[i - 1].cycle > atCycle) i--;
    this.scheduledPinChanges.splice(i, 0, { cycle: atCycle, pin, state });
  }

  /**
   * Synthesize a real bit-level UART frame on the TX pin so an oscilloscope
   * sees a waveform during Serial.print, matching real ATmega328P / ATmega2560
   * behavior. avr8js's USART only intercepts the byte at the UDR0 register
   * level — it never toggles PD1 (Uno/Nano) / PE1 (Mega), so without this
   * shim the TX pin is flat in the scope while real hardware would show the
   * UART frame at the configured baud rate.
   *
   * Frame layout (8N1, the Arduino default):
   *   [start LOW] [data LSB ... data MSB] [parity?] [stop1] [stop2?]
   *
   * We honour avr8js's USART configuration getters (bitsPerChar, parityEnabled,
   * parityOdd, stopBits, baudRate) so unusual configurations stay accurate.
   *
   * Each transition is emitted via onPinChangeWithTime so the oscilloscope
   * stamps it with simulator time (cpu.cycles / 16_000 ms), giving bit-level
   * timing that holds at any sweep speed.
   */
  private emitUartTxFrame(byte: number): void {
    const usart = this.usart;
    if (!usart || !this.cpu || !this.onPinChangeWithTime) return;
    if (!usart.txEnable) return;

    const baud = usart.baudRate;
    if (!baud || baud <= 0) return;

    // ATmega328P (Uno/Nano) UART0: TX = PD1 → Arduino pin 1
    // ATmega2560 (Mega)    UART0: TX = PE1 → Arduino pin 1 (Mega TX0)
    // ATtiny85 has no hardware USART so this method is never called.
    const txPin = 1;

    const freqHz = 16_000_000;
    const cyclesPerBit = freqHz / baud;
    const startCycle = this.cpu.cycles;

    // Build the frame bit-by-bit. UART idles HIGH; start = LOW; data LSB first;
    // optional parity; stop bit(s) HIGH.  Idle->start gives the first transition.
    const dataBits = usart.bitsPerChar; // typically 8
    const bits: boolean[] = [false]; // start bit
    let onesCount = 0;
    for (let i = 0; i < dataBits; i++) {
      const b = (byte >> i) & 1;
      bits.push(b !== 0);
      onesCount += b;
    }
    if (usart.parityEnabled) {
      // Even parity = bit that makes total ones even; odd = total ones odd.
      const parity = usart.parityOdd ? (onesCount % 2 === 0) : (onesCount % 2 !== 0);
      bits.push(parity);
    }
    for (let i = 0; i < usart.stopBits; i++) bits.push(true);

    // Emit only the bits that change state to keep buffer churn minimal.
    // The "previous" state at startCycle is idle HIGH.
    let prevState = true;
    for (let i = 0; i < bits.length; i++) {
      if (bits[i] !== prevState) {
        const timeMs = (startCycle + i * cyclesPerBit) / 16_000;
        this.onPinChangeWithTime(txPin, bits[i], timeMs);
        prevState = bits[i];
      }
    }
    // After the stop bit(s) the line is already HIGH (idle) so no trailing
    // transition is needed — the next byte will start from HIGH automatically.
  }

  /**
   * Seed the TX pin at idle HIGH when the firmware sets TXEN for the first
   * time (typically inside Serial.begin).  Without this seed the scope's
   * "initial state before the first byte" defaults to LOW, hiding the start
   * bit transition of the very first byte sent.
   */
  private handleUartConfigChange(): void {
    if (!this.usart || !this.cpu) return;
    const tx = this.usart.txEnable;
    if (tx && !this.lastTxEnable && this.onPinChangeWithTime) {
      const timeMs = this.cpu.cycles / 16_000;
      this.onPinChangeWithTime(1, true, timeMs);
    }
    this.lastTxEnable = tx;
  }

  /** Flush all scheduled pin changes whose target cycle has been reached. */
  private flushScheduledPinChanges(): void {
    if (this.scheduledPinChanges.length === 0 || !this.cpu) return;
    const now = this.cpu.cycles;
    while (this.scheduledPinChanges.length > 0 && this.scheduledPinChanges[0].cycle <= now) {
      const { pin, state } = this.scheduledPinChanges.shift()!;
      this.setPinState(pin, state);
    }
  }

  /**
   * Fire onPinChangeWithTime for every bit that differs between newVal and oldVal.
   * @param pinMap  Optional explicit per-bit Arduino pin numbers (Mega).
   * @param offset  Legacy pin offset (Uno/Nano): PORTB→8, PORTC→14, PORTD→0.
   */
  private firePinChangeWithTime(
    newVal: number,
    oldVal: number,
    pinMap: number[] | null,
    offset = 0,
  ): void {
    if (!this.onPinChangeWithTime || !this.cpu) return;
    const timeMs = this.cpu.cycles / 16_000;
    const changed = newVal ^ oldVal;
    for (let bit = 0; bit < 8; bit++) {
      if (changed & (1 << bit)) {
        const pin = pinMap ? pinMap[bit] : offset + bit;
        if (pin < 0) continue;
        const state = (newVal & (1 << bit)) !== 0;
        this.onPinChangeWithTime(pin, state, timeMs);
      }
    }
  }

  /**
   * Install the single port listener that feeds both the legacy PORT-diff
   * consumers (PinManager, oscilloscope) and the pin-mode subscribers.
   *
   * avr8js fires this listener on DDR-only writes too (`writeGpio` compares
   * ddr as well as value), which the PORT-diff consumers must keep ignoring —
   * they are defined in terms of PORT register changes — while the pin-mode
   * dispatch needs exactly those events: parking an output at high-Z touches
   * only DDR.
   *
   * @param updatePortPinMap  per-bit pin map handed to PinManager.updatePort
   * @param firePinMap        per-bit pin map for the oscilloscope, or null to
   *                          use `fireOffset + bit`
   * @param modePinMap        per-bit pin map for the pin-mode dispatch
   */
  private installPortHook(
    port: AVRIOPort,
    portName: string,
    ddrAddr: number | undefined,
    updatePortPinMap: number[] | undefined,
    firePinMap: number[] | null,
    fireOffset: number,
    modePinMap: number[],
    readValue: () => number,
    writeValue: (value: number) => void,
  ): void {
    const cpu = this.cpu!;
    let lastDdr = ddrAddr === undefined ? 0 : (cpu.data[ddrAddr] ?? 0);
    // Seeded from live state so the first port event reports only the bits that
    // actually moved, not an 'input' for every untouched pin on the port.
    const modes = Array.from({ length: 8 }, (_, bit) => pinStateToMode(port.pinState(bit)));

    const previousRead = cpu.readHooks[port.portConfig.PIN];
    cpu.readHooks[port.portConfig.PIN] = (address) => {
      for (const pin of modePinMap) {
        if (this.externalPinDrives.has(pin)) this.resolveExternalPin(pin, false);
      }
      return previousRead ? previousRead(address) : cpu.data[address];
    };

    port.addListener((value) => {
      const old = readValue();
      if (value !== old) {
        const ddrMask = ddrAddr === undefined ? undefined : cpu.data[ddrAddr] ?? 0;
        this.pinManager.updatePort(portName, value, old, updatePortPinMap, ddrMask);
        this.firePinChangeWithTime(value, old, firePinMap, fireOffset);
        writeValue(value);
      }

      const ddr = ddrAddr === undefined ? 0 : (cpu.data[ddrAddr] ?? 0);
      if (value === old && ddr === lastDdr) return;
      lastDdr = ddr;
      for (const pin of modePinMap) {
        if (this.externalPinDrives.has(pin)) this.scheduleClockEvent(() => this.resolveExternalPin(pin), 1);
      }
      // Always diff, even with no subscribers, so `modes` stays accurate for a
      // listener that registers mid-run.
      for (let bit = 0; bit < 8; bit++) {
        const pin = modePinMap[bit];
        if (pin < 0) continue;
        const mode = pinStateToMode(port.pinState(bit));
        if (mode === modes[bit]) continue;
        modes[bit] = mode;
        const subscribers = this.pinModeListeners.get(pin);
        if (subscribers) for (const cb of [...subscribers]) cb(mode);
      }
    });
  }

  /**
   * Monitor pin changes and update component states
   */
  private setupPinHooks(): void {
    if (!this.cpu) return;
    console.log('Setting up pin hooks...');

    if (this.boardVariant === 'tiny85') {
      // ATtiny85: PORTB only, PB0-PB5 → pins 0-5. Must pass an explicit pinMap
      // so updatePort uses offset 0 instead of the legacy PORTB offset (8),
      // which would map PB1 → pin 9.
      this.installPortHook(
        this.portB!, 'PORTB', TINY85_DDR_ADDR, TINY85_PIN_MAP, null, 0, TINY85_PIN_MAP,
        () => this.lastPortBValue,
        (v) => { this.lastPortBValue = v; },
      );
    } else if (this.boardVariant === 'mega') {
      for (const [portName, port] of this.megaPorts) {
        const pinMap = MEGA_PORT_BIT_MAP[portName];
        this.megaPortValues.set(portName, 0);
        this.installPortHook(
          port, portName, MEGA_DDR_ADDRS[portName], pinMap, pinMap, 0, pinMap,
          () => this.megaPortValues.get(portName) ?? 0,
          (v) => this.megaPortValues.set(portName, v),
        );
      }
    } else {
      this.installPortHook(
        this.portB!, 'PORTB', UNO_DDR_ADDRS.PORTB, undefined, null, 8, UNO_PIN_MAPS.PORTB,
        () => this.lastPortBValue,
        (v) => { this.lastPortBValue = v; },
      );
      this.installPortHook(
        this.portC!, 'PORTC', UNO_DDR_ADDRS.PORTC, undefined, null, 14, UNO_PIN_MAPS.PORTC,
        () => this.lastPortCValue,
        (v) => { this.lastPortCValue = v; },
      );
      this.installPortHook(
        this.portD!, 'PORTD', UNO_DDR_ADDRS.PORTD, undefined, null, 0, UNO_PIN_MAPS.PORTD,
        () => this.lastPortDValue,
        (v) => { this.lastPortDValue = v; },
      );
    }

    console.log('Pin hooks configured successfully');
  }

  /**
   * Poll OCR registers and notify PinManager of PWM duty cycle changes
   */
  private pollPwmRegisters(): void {
    if (!this.cpu) return;
    // Precise simulated time of this poll (sub-frame). Parts that schedule
    // audio use it to recover the real onset time instead of the frame edge.
    const timeMs = this.cpu.cycles / 16_000;
    const pins = this.pwmPins;
    for (let i = 0; i < pins.length; i++) {
      const entry = pins[i] as { ocrAddr: number; pin: number; tccrAddr?: number; comShift?: number };
      const ocrValue = this.cpu.data[entry.ocrAddr];
      let duty = ocrValue / 255;
      if (entry.tccrAddr !== undefined) {
        const com = (this.cpu.data[entry.tccrAddr] >> entry.comShift!) & 0x3;
        if (com === 0) duty = 0;
      }
      if (duty !== this.lastPwmDuties[i]) {
        this.lastPwmDuties[i] = duty;
        this.pinManager.updatePwm(entry.pin, duty, timeMs);
      }
    }
  }

  /**
   * Start simulation loop
   */
  start(): void {
    if (this.running || !this.cpu) {
      console.warn('Simulator already running or not initialized');
      return;
    }

    this.running = true;
    console.log('Starting AVR simulation...');
    // Browser-only debug hook. Guarded so node-side vitest runs don't
    // ReferenceError on `window` and spam stderr.
    if (typeof window !== 'undefined') {
      const dbg = (window as unknown as { __spiceDebug?: () => void }).__spiceDebug;
      if (typeof dbg === 'function') dbg();
      else console.warn('[spice] __spiceDebug not attached — startSimulation never called');
    }

    // ATmega328p @ 16MHz
    const CPU_HZ = 16_000_000;
    const CYCLES_PER_MS = CPU_HZ / 1000;

    // Cap: never execute more than 50ms worth of cycles in one frame.
    // This prevents a runaway burst when the tab was backgrounded and
    // then becomes visible again (browser may deliver a huge delta).
    const MAX_DELTA_MS = 50;

    let lastTimestamp = 0;
    let frameCount = 0;

    const execute = (timestamp: number) => {
      if (!this.running || !this.cpu) return;

      // Clamp delta so we never overshoot after a paused/backgrounded tab.
      // MAX_DELTA_MS already handles large initial deltas (e.g. first frame),
      // so no separate first-frame guard is needed.
      const rawDelta = timestamp - lastTimestamp;
      const deltaMs = Math.min(rawDelta, MAX_DELTA_MS);
      lastTimestamp = timestamp;

      this.frameBudget = Math.floor(CYCLES_PER_MS * deltaMs * this.speed);
      if (!this.runFrameBudget()) return;

      frameCount++;
      if (frameCount % 60 === 0) {
        console.log(`[CPU] Frame ${frameCount}, PC: ${this.cpu.pc}, Cycles: ${this.cpu.cycles}`);
      }

      this.animationFrame = requestAnimationFrame(execute);
    };

    this.animationFrame = requestAnimationFrame(execute);
  }

  /**
   * Execute what is left of the current frame's instruction budget, stopping
   * early at a runToCycle() ceiling or while a holdUntil() is pending. Returns
   * false when a raised error stopped the simulation.
   */
  private runFrameBudget(): boolean {
    const cpu = this.cpu!;
    try {
      while (this.frameBudget > 0) {
        if (this.holds > 0) break;
        // Park exactly at a runToCycle() target: the first instruction
        // boundary at/after it (overshoot ≤ one instruction, ~4 cycles).
        if (this.pauseAtCycle !== null && cpu.cycles >= this.pauseAtCycle) break;
        avrInstruction(cpu); // Execute the AVR instruction
        cpu.tick(); // Update peripheral timers and cycles
        if (this.scheduledPinChanges.length > 0) this.flushScheduledPinChanges();
        // Poll PWM sub-frame (~every 256 cycles = 16µs) so short OCR pulses
        // (e.g. a metronome click that starts and ends within one 16ms frame)
        // aren't merged or lost at the frame boundary. 256 cycles is far finer
        // than any audible pulse yet light enough not to perturb frame pacing.
        if ((this.frameBudget & 0xff) === 0) this.pollPwmRegisters();
        this.frameBudget--;
      }

      // Final poll at the frame edge to catch the last change.
      this.pollPwmRegisters();
      this.resolveReachedWaiters();

      // Try to drain any pending RX byte every frame. The primary
      // drain path is onRxComplete (re-fires after each successful
      // delivery), but that callback only ever fires AFTER a byte was
      // accepted — if the very first delivery attempt fails (sketch
      // hasn't called Serial.begin yet, so rxEnable is false) nothing
      // would ever re-kick the queue and bytes from a sibling board
      // sit there forever. A per-frame retry is cheap (no-op when the
      // queue is empty or rxBusyValue is set) and makes the link
      // self-heal across both startup races and Serial.end()/begin()
      // toggles in the sketch.
      if (this.serialRxQueue.length > 0) this.drainSerialRxQueue();
    } catch (error) {
      console.error('Simulation error:', error);
      // Parts run inside this loop and refuse an operation with a plain
      // Error; any other class is a bug in a part or the simulator.
      const err = error as Error;
      this.stop(err.constructor === Error
        ? new FirmwareRejected(`${REJECTED}: ${err.message}`)
        : new Error(`simulator raised: ${err.message}`));
      return false;
    }
    return true;
  }

  /**
   * Freeze the CPU at the current instruction boundary until `done` settles,
   * then finish the interrupted frame. Lets an asynchronous consumer (the
   * SPICE solve of a pin edge) act at the exact cycle before the firmware
   * runs on. A rejected `done` stops the simulation with that cause.
   */
  holdUntil(done: Promise<void>): void {
    this.holds++;
    done.then(
      () => {
        this.holds--;
        if (this.holds === 0 && this.running) this.runFrameBudget();
      },
      (error: Error) => {
        this.holds--;
        this.stop(error);
      },
    );
  }

  /**
   * Stop simulation
   */
  stop(cause: Error = new Error('simulator stopped before reaching target cycle')): void {
    if (!this.running) return;

    this.running = false;
    if (this.animationFrame !== null) {
      cancelAnimationFrame(this.animationFrame);
      this.animationFrame = null;
    }
    this.scheduledPinChanges = [];

    // Fail pending runToCycle() waiters loudly (a crash inside execute lands
    // here via its catch) instead of leaving their awaiters hung forever.
    this.pauseAtCycle = null;
    const waiters = this.pauseWaiters;
    this.pauseWaiters = [];
    for (const w of waiters) {
      w.reject(cause);
    }

    // Drop any bytes the previous run had queued for the sketch's RX
    // but never delivered (RX disabled, busy, or the sketch hadn't
    // reached Serial.begin yet). Without this the next run starts with
    // a stale tail that drains into the fresh USART before the sketch
    // is ready, and from the user's point of view the link is "dead".
    this.serialRxQueue = [];

    console.log('AVR simulation stopped');
  }

  /**
   * Reset simulator (re-run program from scratch without recompiling)
   */
  reset(): void {
    this.stop();
    if (this.program) {
      console.log('Resetting AVR CPU...');
      this.buildCpu(this.program);
      this.restartLocalParts();
      console.log('AVR CPU reset complete');
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  setSpeed(speed: number): void {
    this.speed = Math.max(0.1, Math.min(10.0, speed));
    console.log(`Simulation speed set to ${this.speed}x`);
  }

  getSpeed(): number {
    return this.speed;
  }

  step(): void {
    if (!this.cpu) return;
    avrInstruction(this.cpu);
    this.cpu.tick();
    if (this.scheduledPinChanges.length > 0) this.flushScheduledPinChanges();
  }

  /**
   * Run until cpu.cycles >= targetCycle, then park the run loop (0 instructions
   * per frame) until a later runToCycle raises the ceiling. Precision: one
   * instruction boundary (≤ ~4 cycles / 0.25 µs overshoot). Resolves
   * immediately if the target is already reached; rejects if the simulator is
   * not running, or stops before reaching it.
   */
  runToCycle(targetCycle: number): Promise<void> {
    if (!this.cpu) return Promise.reject(new Error('runToCycle: no program loaded'));
    if (!this.running) return Promise.reject(new Error('runToCycle: simulator not running'));
    // Never lower an armed ceiling: a stale lower target must not un-park a
    // later one. Callers advance targets monotonically.
    this.pauseAtCycle = Math.max(targetCycle, this.pauseAtCycle ?? 0);
    if (this.cpu.cycles >= targetCycle) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.pauseWaiters.push({ target: targetCycle, resolve, reject });
    });
  }

  /** Resolve runToCycle() waiters whose target cycle has been reached. */
  private resolveReachedWaiters(): void {
    if (this.pauseWaiters.length === 0 || !this.cpu) return;
    const cycles = this.cpu.cycles;
    const still: typeof this.pauseWaiters = [];
    for (const w of this.pauseWaiters) {
      if (cycles >= w.target) w.resolve();
      else still.push(w);
    }
    this.pauseWaiters = still;
  }

  /**
   * Arduino pin → the port it lives on and its bit within that port, for the
   * current board variant. Static (no live port objects), so it answers
   * correctly before loadHex has built any AVRIOPort. Returns null for a pin
   * this board doesn't expose.
   */
  private pinToPortAddress(arduinoPin: number): { portName: string; bit: number } | null {
    if (this.boardVariant === 'mega') {
      return MEGA_PIN_TO_PORT[arduinoPin] ?? null;
    }
    if (this.boardVariant === 'tiny85') {
      if (arduinoPin >= 0 && arduinoPin <= 5) return { portName: 'PORTB', bit: arduinoPin };
      return null;
    }
    if (arduinoPin < 0) return null;
    if (arduinoPin <= 7) return { portName: 'PORTD', bit: arduinoPin };
    if (arduinoPin <= 13) return { portName: 'PORTB', bit: arduinoPin - 8 };
    if (arduinoPin <= 19) return { portName: 'PORTC', bit: arduinoPin - 14 };
    return null;
  }

  /** Live AVRIOPort + bit for an Arduino pin; null before loadHex. */
  private resolvePort(arduinoPin: number): { port: AVRIOPort; bit: number } | null {
    const addr = this.pinToPortAddress(arduinoPin);
    if (!addr) return null;
    const port =
      this.boardVariant === 'mega'
        ? this.megaPorts.get(addr.portName)
        : addr.portName === 'PORTB'
          ? this.portB
          : addr.portName === 'PORTC'
            ? this.portC
            : this.portD;
    if (!port) return null;
    return { port, bit: addr.bit };
  }

  /**
   * Set the state of an Arduino pin externally (e.g. from a UI button)
   */
  setPinState(arduinoPin: number, state: boolean): void {
    const resolved = this.resolvePort(arduinoPin);
    resolved?.port.setPin(resolved.bit, state);
  }

  setExternalPinDrive(pin: number, owner: string, drive: PinDrive | null): void {
    if (!this.resolvePort(pin)) throw new Error(`physical pin drive: invalid GPIO ${pin}`);
    if (drive !== null) validatePinDrive(drive);
    let sources = this.externalPinDrives.get(pin);
    if (!sources) { sources = new Map(); this.externalPinDrives.set(pin, sources); }
    sources.set(owner, drive);
    this.resolveExternalPin(pin);
  }

  removeExternalPinDrive(pin: number, owner: string): void {
    const sources = this.externalPinDrives.get(pin);
    if (!sources) return;
    sources.delete(owner);
    if (sources.size === 0) this.externalPinDrives.delete(pin);
    this.resolveExternalPin(pin);
  }

  hasExternalPinDrive(pin: number): boolean { return this.externalPinDrives.has(pin); }

  /** The MCU's own drive on a pin in `mode`; null for a bare input. */
  mcuPinDrive(mode: PinMode): PinDrive | null {
    if (mode === 'output-high') return { voltage: 5, resistance: 25 };
    if (mode === 'output-low') return { voltage: 0, resistance: 25 };
    if (mode === 'input-pullup') return { voltage: 5, resistance: 45000 };
    if (mode === 'input') return null;
    throw new Error(`physical pin drive: unknown mode ${mode}`);
  }

  getResolvedPinVoltage(pin: number): number | null {
    return resolvePinVoltage([...(this.externalPinDrives.get(pin)?.values() ?? []), this.mcuPinDrive(this.getPinMode(pin))]);
  }

  getResolvedPinState(pin: number): { voltage: number | null; state: 'floating' | 'low' | 'high' | 'indeterminate'; contended: boolean } {
    const voltage = this.getResolvedPinVoltage(pin);
    const drives = [...(this.externalPinDrives.get(pin)?.values() ?? [])].filter((drive): drive is PinDrive => drive !== null);
    const mode = this.getPinMode(pin);
    if (mode === 'output-high' || mode === 'output-low') drives.push({ voltage: mode === 'output-high' ? 5 : 0, resistance: 25 });
    const strong = drives.filter((drive) => drive.resistance <= 500);
    const contended = strong.some((drive) => drive.voltage <= 1.5) && strong.some((drive) => drive.voltage >= 3);
    const state = voltage === null ? 'floating' : voltage <= 1.5 ? 'low' : voltage >= 3 ? 'high' : 'indeterminate';
    return { voltage, state, contended };
  }

  onResolvedPinVoltage(pin: number, callback: (voltage: number | null) => void): () => void {
    let listeners = this.externalPinListeners.get(pin);
    if (!listeners) { listeners = new Set(); this.externalPinListeners.set(pin, listeners); }
    listeners.add(callback);
    return () => {
      listeners!.delete(callback);
      if (listeners!.size === 0) this.externalPinListeners.delete(pin);
    };
  }

  private resolveExternalPin(pin: number, notify = true): void {
    const resolved = this.resolvePort(pin);
    if (!resolved) return;
    const voltage = this.getResolvedPinVoltage(pin);
    if (voltage !== null) {
      if (voltage > 1.5 && voltage < 3) {
        if (notify) for (const callback of this.externalPinListeners.get(pin) ?? []) callback(voltage);
        return;
      }
      const high = voltage >= 3;
      resolved.port.setPin(resolved.bit, high);
      // avr8js mirrors its output latch into PIN; external loading can change
      // the pad voltage even when DDR selects output. Do not override timers.
      const pinAddress = resolved.port.portConfig.PIN;
      const mask = 1 << resolved.bit;
      if (high) this.cpu!.data[pinAddress] |= mask;
      else this.cpu!.data[pinAddress] &= ~mask;
    }
    if (notify) for (const callback of this.externalPinListeners.get(pin) ?? []) callback(voltage);
  }

  /**
   * What the MCU is currently doing with a pin (driving HIGH/LOW, floating
   * input, or input with pull-up). Reads DDR+PORT live, so it is valid at any
   * point inside a scan. Pins report `'input'` before loadHex — the true reset
   * state of an AVR GPIO.
   */
  getPinMode(arduinoPin: number): PinMode {
    const resolved = this.resolvePort(arduinoPin);
    if (!resolved) return 'input';
    return pinStateToMode(resolved.port.pinState(resolved.bit));
  }

  /**
   * Subscribe to pin-direction/level changes — the DDR+PORT composite, unlike
   * pinManager.onPinChange which only sees PORT register diffs and is blind to
   * an output being parked at high impedance. Returns an unsubscribe function,
   * or null when the pin doesn't map to a GPIO port on this board.
   */
  onPinModeChange(arduinoPin: number, cb: (mode: PinMode) => void): (() => void) | null {
    if (!this.pinToPortAddress(arduinoPin)) return null;
    let subscribers = this.pinModeListeners.get(arduinoPin);
    if (!subscribers) {
      subscribers = new Set();
      this.pinModeListeners.set(arduinoPin, subscribers);
    }
    subscribers.add(cb);
    return () => {
      subscribers!.delete(cb);
      if (subscribers!.size === 0) this.pinModeListeners.delete(arduinoPin);
    };
  }

  /**
   * Subscribe to actual line-level changes of a pin — the PIN register bit,
   * which avr8js recomputes on PORT writes, DDR direction flips, AND external
   * setPin drives. pinManager.onPinChange only reflects PORT register diffs,
   * so it never fires when an open-drain master releases the bus by flipping
   * DDR to input without touching PORT (how the OneWire library idles the
   * 1-Wire bus). Piggybacks on avr8js's per-bit externalClockListeners slot.
   * A timer whose external clock input is on that bit (T0/T1: the Uno's D4/D5)
   * rewrites the slot on every clock-select change, so the slot becomes an
   * accessor: the timer's writes land beside the subscribers, not over them.
   *
   * Returns an unsubscribe function, or null when the pin has no port (or the
   * board variant has no port for it).
   */
  onLineChange(arduinoPin: number, cb: (state: boolean) => void): (() => void) | null {
    const resolved = this.resolvePort(arduinoPin);
    if (!resolved) return null;
    const { port, bit } = resolved;
    let perBit = this.lineListeners.get(port);
    if (!perBit) {
      perBit = [];
      this.lineListeners.set(port, perBit);
    }
    if (!perBit[bit]) {
      const lineSubscribers = new Set<(state: boolean) => void>();
      perBit[bit] = lineSubscribers;
      let timerListener = port.externalClockListeners[bit];
      const dispatch = (value: boolean) => {
        timerListener?.(value);
        for (const subscriber of lineSubscribers) subscriber(value);
      };
      Object.defineProperty(port.externalClockListeners, bit, {
        get: () => dispatch,
        set: (listener: ((value: boolean) => void) | null) => {
          timerListener = listener;
        },
      });
    }
    const subscribers = perBit[bit];
    subscribers.add(cb);
    return () => {
      subscribers.delete(cb);
    };
  }

  getUsart1Registers(): { status: number; controlB: number; controlC: number; ubrr: number } {
    if (this.boardVariant !== 'mega' || !this.cpu || !this.usart1) throw new Error('USART1 register snapshot requires an initialized Mega');
    return { status: this.cpu.data[0xc8], controlB: this.cpu.data[0xc9], controlC: this.cpu.data[0xca], ubrr: (this.cpu.data[0xcd] << 8) | this.cpu.data[0xcc] };
  }

  /** Create the Mega's USART1 and hook its callbacks to the simulator-held fields. */
  private buildUsart1(): AVRUSART {
    const usart1 = new AVRUSART(this.cpu!, megaUsart1Config, 16000000);
    // UDRE is a level flag; interrupt entry must not clear an empty UDR.
    (usart1 as unknown as { UDRE: { constant: boolean } }).UDRE.constant = true;
    usart1.onByteTransmit = (value: number) => {
      if (this.onSerial1Transmit) this.onSerial1Transmit(value);
    };
    const dataRead = this.cpu!.readHooks[megaUsart1Config.UDR]!;
    this.cpu!.readHooks[megaUsart1Config.UDR] = (address) => {
      const value = dataRead(address);
      this.onSerial1Read?.();
      return value;
    };
    return usart1;
  }

  /**
   * Run a callback at an exact future CPU cycle (between instructions), via
   * avr8js's clock event queue. Used by UART peripheral parts to emit
   * periodic traffic on the cycle clock instead of wall-clock setTimeout.
   * Events die with the CPU on loadHex()/reset(); parts re-register on
   * simulation start.
   */
  scheduleClockEvent(callback: () => void, cyclesFromNow: number): void {
    if (!this.cpu) {
      throw new Error('scheduleClockEvent: CPU not initialized');
    }
    this.cpu.addClockEvent(callback, cyclesFromNow);
  }

  /** Raise a part's error on the next CPU cycle, from code the CPU loop does
   *  not run (a subscriber whose publisher swallows errors). */
  raiseOnClock(error: unknown): void {
    this.scheduleClockEvent(() => { throw error; }, 1);
  }

  /**
   * Send a byte to the Arduino serial port (RX) — as if typed in the Serial Monitor.
   *
   * AVR has no hardware RX FIFO, so avr8js's writeByte() rejects every
   * call while rxBusyValue is set (one full cyclesPerChar after the
   * previous byte). A naive loop would only deliver the first character.
   * Queue the bytes here and drain one at a time from onRxComplete.
   */
  serialWrite(text: string): void {
    if (!this.usart) return;
    for (let i = 0; i < text.length; i++) {
      this.serialRxQueue.push(text.charCodeAt(i));
    }
    this.drainSerialRxQueue();
  }

  /**
   * Pump the next pending RX byte into the USART. Called once from
   * serialWrite() to kick the pipeline, then re-armed from
   * usart.onRxComplete after every byte the sketch actually receives.
   * The cyclesPerChar gap that avr8js enforces between writeByte calls
   * gives the sketch time to read UDR0 between bytes — same pacing the
   * real chip sees at the configured baud rate.
   */
  private drainSerialRxQueue(): void {
    if (!this.usart) return;
    if (this.serialRxQueue.length === 0) return;
    const next = this.serialRxQueue[0];
    if (this.usart.writeByte(next)) {
      this.serialRxQueue.shift();
    }
  }

  /**
   * Register a virtual I2C device on the bus (e.g. RTC, sensor).
   */
  addI2CDevice(device: I2CDevice): void {
    if (this.i2cBus) {
      this.i2cBus.addDevice(device);
    }
  }

  /**
   * Register a virtual SPI slave. The device is selected while its CS pin
   * reads LOW, which is how a real SPI slave decides whether a transfer on
   * the shared bus is addressed to it.
   */
  addSpiDevice(device: SpiDevice): void {
    this.spiDevices.set(device.csPin, device);
  }

  removeSpiDevice(csPin: number): void {
    this.spiDevices.delete(csPin);
  }

  /**
   * Resolve one SPI transfer to the byte the slave puts on MISO. With no
   * device selected the bus floats; the master reads back what it sent,
   * which is the long-standing loopback behavior.
   */
  private handleSpiByte(value: number): number {
    for (const device of this.spiDevices.values()) {
      if (!this.pinManager.getPinState(device.csPin)) return device.onTransfer(value);
    }
    return value;
  }

  /**
   * Remove a virtual I2C device by address.  Mirrors RP2040Simulator's
   * `removeI2CDevice(addr, bus)` shape so Interconnect / parts can use
   * the same uniform API across boards.
   */
  removeI2CDevice(address: number, _bus: 0 | 1 = 0): void {
    this.i2cBus?.removeDevice(address);
  }

  /**
   * Get the I2CBusManager for a given hardware I2C bus.  AVR has only
   * one TWI so `bus` is ignored.  Available from construction time so
   * Interconnect can install cross-board I2C bridges immediately
   * (the bus's master peripheral is swapped in later by `loadHex`).
   */
  getI2CBus(_bus: 0 | 1 = 0): I2CBusManager {
    return this.i2cBus;
  }

  // ── Generic sensor registration (board-agnostic API) ──────────────────────
  // An AVR_LOCAL_PARTS part runs embedgym_parts/registry.py's model on Pyodide, with
  // this simulator as its host; every other part runs its own frontend logic.

  private localParts = new Map<number, {
    part: LocalPart; type: string; props: Record<string, unknown>; partPins?: LocalPartPins;
    restartProps?: () => Record<string, unknown>; inputs: number[];
  }>();

  private partStates = new Map<number, (values: Record<string, unknown>) => void>();

  /** Declines until both the CPU and the Python part models exist; the canvas
   *  re-attaches the part then. A reset re-attaches it with `restartProps()`,
   *  else with its attach props and every update since. */
  registerSensor(type: string, pin: number, props: Record<string, unknown>, partPins?: LocalPartPins,
    restartProps?: () => Record<string, unknown>): boolean {
    if (!AVR_LOCAL_PARTS.has(type) || this.cpu === null || !pythonModelsLoaded()) return false;
    if (this.localParts.has(pin)) throw new Error(`${type}: sensor pin ${pin} already holds a part`);
    const part = attachLocalPart(this, type, pin, props, partPins);
    this.localParts.set(pin, { part, type, props: { ...props }, partPins, restartProps, inputs: modelDrivenInputs(type, pin, props) });
    return true;
  }

  // Upstream parts (ProtocolParts, SensorParts, BasicParts) call these after
  // registerSensor declined, so a pin with no local part is a no-op.
  updateSensor(pin: number, props: Record<string, unknown>): void {
    const local = this.localParts.get(pin);
    if (!local) return;
    local.part.update(props);
    if (!local.restartProps) Object.assign(local.props, props);
  }

  unregisterSensor(pin: number): void {
    const local = this.localParts.get(pin);
    if (!local) return;
    this.localParts.delete(pin);
    local.part.detach();
  }

  /** A local part's model sets this input pin's level; connectDigitalInputsToMcu skips it. */
  modelDrivesInput(gpio: number): boolean {
    return [...this.localParts.values()].some((local) => local.inputs.includes(gpio));
  }

  /** The local part at `pin` reports its element properties to `apply`; the returned release ends that. */
  onPartState(pin: number, apply: (values: Record<string, unknown>) => void): () => void {
    if (this.partStates.has(pin)) throw new Error(`sensor pin ${pin}: part state already taken`);
    this.partStates.set(pin, apply);
    return () => { this.partStates.delete(pin); };
  }

  reportPartState(pin: number, values: Record<string, unknown>): void {
    const apply = this.partStates.get(pin);
    if (!apply) throw new Error(`part state: no part takes the state of sensor pin ${pin}`);
    apply(values);
  }

  /** A reset power-cycles the local parts: the clock restarts, so each gets a
   *  fresh model with its latest values. */
  private restartLocalParts(): void {
    for (const [pin, local] of this.localParts) {
      local.part.detach();
      local.part = attachLocalPart(this, local.type, pin, local.restartProps?.() ?? local.props, local.partPins);
    }
  }

  getI2CDevice(address: number): I2CDevice | undefined {
    return this.i2cBus.listDevices().find((device) => device.address === address);
  }
}
