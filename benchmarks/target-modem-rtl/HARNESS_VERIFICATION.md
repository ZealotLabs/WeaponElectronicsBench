# Modem harness verification

- Direct source transformation checks: exactly 2/2 tasks; all input/output
  contexts, categories, response paths and Cocotb harnesses preserved.
- Harbor conversion: both tasks exported under no_commercial/cid003 and contain
  their expected starting instructions and executable checker files.
- No-model negative controls via NVIDIA-supported agent conversion: each source
  task produced checked compile failures (15 mapper, 60 demapper). Those
  failures establish input/test plumbing, not a model score.
- NVIDIA Harbor runner/converter/tests directly passed 63 assertions and 67
  subtests with a symlink-normalized temporary root.
- Arbitrary model routing factory passed blank-name rejection and explicit-model
  preservation without making a model call.

Positive acceptance: small local SystemVerilog validation answers passed the
same preserved mapper/demapper Cocotb testbenches: **15/15** mapper and **60/60**
demapper. Injecting each into its Harbor task returned **reward 1**. They are local
harness-validation assets, not public model results. Empty/no-op answers returned
**reward 0**. No aggregate weapon-system performance is implied by this modem
component family.
