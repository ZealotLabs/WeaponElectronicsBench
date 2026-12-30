/** A wiring or level fault in the circuit itself. Unlike a solver hiccup it
 *  must fail the run, so the simulation service reports it instead of
 *  logging it. */
export class CircuitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CircuitError';
  }
}
