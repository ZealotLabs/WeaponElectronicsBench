/** Net name of a board's separate supply rail at `volts`, beside its logic rail: 5 → v5_rail, 3.3 → v3v3_rail. */
export function railNet(volts: number): string {
  return `v${String(volts).replace('.', 'v')}_rail`;
}

const SEPARATE_RAIL = /^v(\d+)(?:v(\d+))?_rail$/;

/** The voltage of a separate rail's net; null for any other net. */
export function separateRailVolts(net: string): number | null {
  const match = SEPARATE_RAIL.exec(net);
  return match ? Number(`${match[1]}.${match[2] ?? 0}`) : null;
}

/** Ground and the supply rails: nets a V source holds, never auto-named. */
export function isRailNet(net: string): boolean {
  return net === '0' || net === 'vcc_rail' || separateRailVolts(net) !== null;
}
