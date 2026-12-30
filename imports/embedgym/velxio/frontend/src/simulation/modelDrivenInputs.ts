/**
 * MCU input pins whose level a part model sets on the CPU's clock (a backend
 * worker's model, or embedgym_parts/registry.py's on the AVR), from the registration
 * pin and properties. The SPICE solve, which lands levels asynchronously, must
 * leave them alone even when resistors make it source their nets.
 */
const MODEL_DRIVEN_INPUTS: Record<string, (pin: number, properties: Record<string, unknown>) => unknown[]> = {
  'hc-sr04': (_, properties) => [properties.echo_pin],
  mpr121: (_, properties) => ['int_pin', ...Array.from({ length: 8 }, (_, i) => `e${i + 4}_pin`)].map((key) => properties[key]),
  hm10: (_, properties) => [properties.tx_pin, ...Object.values(properties.pads as Record<string, { gpio: number | null }>).map((net) => net.gpio)],
  pa1616s: (pin, properties) => [pin, properties.fix_pin, properties.pps_pin],
  'pir-motion-sensor': (pin) => [pin],
  'shock-sensor': (pin) => [pin],
  'ky-040': (pin, properties) => [pin, properties.dt_pin, properties.sw_pin],
};

export function modelDrivenInputs(type: string, pin: number, properties: Record<string, unknown>): number[] {
  return (MODEL_DRIVEN_INPUTS[type]?.(pin, properties) ?? []).filter((gpio): gpio is number => typeof gpio === 'number');
}
