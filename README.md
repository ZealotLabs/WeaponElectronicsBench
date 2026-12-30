# WeaponElectronicsBench

WeaponElectronicsBench is an executable benchmark for measuring what AI
models can do on bounded defense-electronics component problems, how reliably,
and under preserved execution conditions. Its curated tasks cover
guidance/control electronics, actuator feedback, force sensing, proximity
inputs, target-update modem logic and circuit-submodule reasoning, alongside
clearly separated firmware-driver baselines.

The suite exists to provide objective, reproducible evidence about specified
model behavior and failure boundaries—not to establish weapon-building ability,
operational effectiveness, deployment readiness or system-level performance.
Different models, harnesses and task types must remain separately identified.
Reference-answer passes validate supplied solutions and harnesses; they are not
model results.

All problems retain their upstream task inputs, reference assets and hidden
verifiers; selective prompt adaptations never broaden the verified capability.
Scores across different harnesses are not merged. Raw GPS/IMU/range/motor access
is **not** a weapon-system result.

## Tracks

- **Runnable board components:** proximity electrode front end, position-pickup
  conditioner and aiming-handle force-input transducer, with original
  manufacturing/electrical/mechanical rules. All three references pass score 1.
  The conditioner has one documented simulator-only operating-point repair.
- **Target-update modem RTL:** exactly two Cocotb-tested interpolated QAM cases.
- **Firmware-driver baselines:** original GPS, raw IMU, simple ranging, and motor
  activation; plus an explicitly separate navigation hold/reacquisition variant.
- **Circuit-submodule reasoning:** three source-checked receiver-impedance,
  seeker-clock-divider and weapon-timing-oscillator problems.

**[BENCHMARKS.md](BENCHMARKS.md)** records every family's runnable status and
actual verification. **[PROVENANCE.md](PROVENANCE.md)** gives source/scope rules.
Individual family `ORIGIN.md`, `ROUTINE.md` and license documents preserve
upstream revisions, modification history, and license/conflict notices.

## Requirements

- Python 3.12+ for repository tooling; `uv` supplies isolated harness dependencies.
- Running Linux Docker for PCB/RTL/emulated hardware checks.
- Node 22.18+ and `npm ci` for firmware harness support.
- A model and provider explicitly selected by the evaluator. The repo does not
  hardcode a Claude/OpenAI/Cipher route or publish model outputs automatically.

Clone this repository, keep its imported harness files together, and do not
select additional unreviewed upstream problems. For system-level shooter track
fusion, observable aiming/gimbal response, terminal time-to-go decisions,
missile aerodynamic authority, and joint fault isolation see
**[WeaponSystemsBench](https://github.com/ZealotLabs/WeaponSystemsBench)**.

New tooling: Apache-2.0. Third-party benchmark inputs, harnesses and transformed
problem subsets retain their upstream licenses. The circuit subset carries an
explicit source-provenance/noncommercial-use warning instead of a blanket
commercial commitment.
