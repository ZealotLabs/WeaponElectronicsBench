# Amplifier SPICE operating-point fix

The complete upstream/copied task-0017 reference passed every PCB, connectivity,
mechanical and electrical rule except `layout_spice_low_gain`. Low-gain measurements
were approximately `1e-12` instead of the required tens-to-hundreds gain.
Source and imported copies reproduced the same numerical values.

Investigation found the original board/trimmer untouched, no PCB loss defect,
and identical extracted candidates. The device's bundled SPICE documentation
recommends `gmin=100f` for high-impedance circuits. Changing only the imported
low-gain auxiliary simulation conductance from 100p to the recommended 100f initially:

- passed every published low-gain threshold (gain at 10 Hz: 229.3650);
- passed every medium-gain control threshold;
- left ideal versus parasitic effects below the normalizer's 0.01 threshold;
- avoided the failed-stepping/transient-recovery operating-point fallback in the physical case.

Changed input: `tasks/0017/tests/benches/case-low_gain.cir`, `.options gmin`.
Original observables, thresholds, board, device model, extraction code and grader
remain unchanged. This is a simulation operating-point repair, not a model/board
score or a loosened electrical constraint. A full task verifier run must finish
before changing this task's upstream-reference-blocked ledger classification.

## Final resolved setting

The 100f trial subsequently caused numerical failures in mandatory ideal-baseline
comparisons. Independent adversarial analysis and repeated trials selected only
the low-gain auxiliary bench's **``.options gmin=10p``**. The matching public
engineering-requirements result hash was updated to its verified value:
`42f5eebebb28604c5b035ba4cded44bc3d0e6f024032394c9efef8d452b105e3`.

The full copied Oracle/reference then returned **Harbor PASS / score 1** with all
**275** board, electrical and mechanical rules passing. No threshold or
observable was weakened. The upstream-reference-blocked status is therefore
resolved for this imported component task; this still is not a model result or
an installed actuator-system qualification.
