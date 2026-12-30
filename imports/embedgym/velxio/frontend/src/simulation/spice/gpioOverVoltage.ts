import { BOARD_PIN_GROUPS } from './boardPinGroups';
import type { BoardKind } from '../../types/board';
import type { TimeWaveforms } from './types';

// GPIO pad names on the boards that declare `gpio_vmax`: bare ESP32-S3 GPIO
// numbers and nRF52840 `P<port>.<pin>`.
const GPIO_PIN_RE = /^(\d+|P[01]\.\d\d)$/;

/**
 * One message per board GPIO whose solved net exceeds the board's
 * `gpio_vmax` (its pads are not 5 V tolerant). A `.tran` solve is judged by
 * its highest sample.
 */
export function findGpioOverVoltages(
  boards: ReadonlyArray<{ id: string; boardKind: string }>,
  pinNetMap: ReadonlyMap<string, string>,
  nodeVoltages: Readonly<Record<string, number>>,
  timeWaveforms?: TimeWaveforms,
): string[] {
  const problems: string[] = [];
  for (const board of boards) {
    const vmax = BOARD_PIN_GROUPS[board.boardKind as BoardKind]?.gpio_vmax;
    if (vmax === undefined) continue;
    const prefix = `${board.id}:`;
    for (const [key, net] of pinNetMap) {
      if (!key.startsWith(prefix)) continue;
      const pinName = key.slice(prefix.length);
      if (!GPIO_PIN_RE.test(pinName)) continue;
      const samples = timeWaveforms?.nodes.get(net);
      const volts = samples && samples.length > 0 ? Math.max(...samples) : nodeVoltages[net];
      if (volts === undefined || !(volts > vmax)) continue;
      problems.push(`${board.id} GPIO ${pinName} is at ${volts.toFixed(2)} V, above its ${vmax} V limit (not 5 V tolerant)`);
    }
  }
  return problems;
}
