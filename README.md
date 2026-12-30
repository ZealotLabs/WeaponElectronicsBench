# WeaponElectronicsBench

WeaponElectronicsBench is an executable benchmark measuring how successfully AI
models solve bounded defense-electronics component problems. Its curated tasks
cover guidance/control electronics, actuator feedback, force sensing, proximity
inputs, target-update modem logic and circuit-submodule reasoning, alongside
firmware-driver baselines.

Models are increasingly used in engineering and development whether we measure
their capabilities or not. WeaponElectronicsBench provides concrete evidence of
both what they can do and where they fall short on defense-electronics component
problems, rather than leaving us to guess how much they can aid weapon-system
development.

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
