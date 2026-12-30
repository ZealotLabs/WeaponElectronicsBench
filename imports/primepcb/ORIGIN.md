# PrimePCB import

Source: https://github.com/evolvent-ai/PrimePCB
Revision: `704cfebbe488686fcb76d6a3816875b93ba7a614`
License: Apache-2.0; see [LICENSE](LICENSE) and [CITATION.cff](CITATION.cff).

Complete task directories 0005, 0017 and 0046 were cherry-picked, including
starting/reference PCB files, circuit/netlist files, STEP enclosure geometry,
electrical requirements, duplicate benches, hidden checks and task definitions.
No other PCB problems are copied.

These are **component** problems, not system qualification:
- 0005: parametric capacitive-proximity electrode front end; no nose/firing/range qualification.
- 0017: bench-evaluated conditioning PCB for low-frequency differential position pickup; no actuator-loop/flight/power qualification.
- 0046: gunner aiming-handle force-input strain transducer; no closed-loop aiming/force calibration claim.

All original physical/electrical numerical limits and hidden grading rules are
preserved. Only bounded problem/task narrative and unused condition labels are
adapted to avoid misleading whole-system assertions.

Run an unmodified upstream reference for any task with Harbor installed and a
running Linux Docker engine:

```sh
harbor run -p imports/primepcb/tasks/0046 -a oracle -e docker
```
