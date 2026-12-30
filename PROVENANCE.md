# Provenance and scope

WeaponElectronicsBench measures model behavior on independently sourced,
executable component problems. Its purpose is bounded, reproducible evaluation
of what AI systems can do—not certification of weapon engineering, operational
effectiveness or autonomous readiness.
It does not combine their scores into an operational weapon-system score.
Operational shooter, guidance/control, terminal tracking, aerodynamics and
cross-subsystem tasks belong in
[WeaponSystemsBench](https://github.com/ZealotLabs/WeaponSystemsBench).

Every imported family retains the upstream problem inputs, hidden graders, and
reference solutions needed to execute it. A contextual rewrite never broadens
what the original tests demonstrate. Raw driver baselines are explicitly
separated from defense-specific problems.

Per-family source locations, revisions, import transforms, license obligations,
and verification results live beside each family. Planned tasks must not be
advertised as executable benchmarks.

| Family | Source | Selected tasks | Runtime | Verification |
|---|---|---|---|---|
| PrimePCB component adapters | evolvent-ai/PrimePCB | Position-pickup conditioner, aiming-handle force-input transducer, parametric proximity electrode board | Harbor/Docker | All 3 copied reference answers PASS / score 1; see documented auxiliary-SPICE repair for conditioner. |
| Target-state modem RTL | NVlabs/CVDP + benchmark dataset | Audited interpolated QAM mapper/demapper family | Cocotb/Docker | Both preserved graders pass local validation RTL (15/15 and 60/60 Cocotb, Harbor reward 1). Empty answer reward 0. |
| Weapon-timed driver baselines | functions-lab/EmbedGym | Navigation receiver, turret IMU acquisition, range acquisition, and selected power/load behavior | MCU emulation/Docker | All five firmware problems pass all six targets, including the separate bounded receiver hold variant. Raw baselines are not system results. |
| Electrical foundations | EEE-Bench CVPR 2025 | Reviewed receiver impedance, reference-clock divider, timing oscillator problems | Deterministic local comparison | Exact correct answers pass; wrong/malformed answers rejected. Noncommercial/source-lineage warning remains. |

WeaponSystemsBench owns planned Kalman/fusion, observable turret dynamics,
terminal time-to-go filtering, missile aerodynamic authority and joint
fault-isolation tasks. No score here substitutes for those system-level tests.
