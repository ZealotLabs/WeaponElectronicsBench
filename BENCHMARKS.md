# Execution and provenance ledger

No model score is claimed for any family below. Each family keeps its original
verifier and its own workflow; raw component/baseline counts are not combined
into a weapon-system score. Any future model report must retain task coverage,
model/agent configuration, resource limits, attempted and failed outcomes,
available cost information, and
scenario limitations—not only selected successful attempts.

| Problem family | Selected problems | Runnable status | Verification so far |
|---|---:|---|---|
| Parametric proximity electrode board | 1 | Runnable component task | Copied Oracle/reference: **PASS / score 1**, original electrical, mechanical and routing rules. |
| Aiming-handle force-input transducer | 1 | Runnable component task | Copied Oracle/reference: **PASS / score 1**, original analog/flexure/mechanical rules. |
| Position-pickup conditioning PCB | 1 | Runnable component task | Copied Oracle/reference: **PASS / score 1**. A simulator-only gmin repair is documented; thresholds, observables and the PCB are unchanged. |
| Target-update modem RTL pair | 2 | Runnable component tasks | Local validation RTL: mapper **15/15 Cocotb**, demapper **60/60 Cocotb**, Harbor **reward 1 each**. Empty answers **reward 0**. Not model results. |
| GPS, IMU, range and motor baselines | 4 | Raw baselines only; reference passes | All six targets pass each preserved task: raw GPS **6/6**, IMU scaling **2/2**, range **5/5**, motor activation **16/16** per target. No aiming, fusion, or system qualification. |
| GPS hold/recovery receiver | 1 | Bounded receiver-state task; reference passes | All six targets **14/14** each, including loss, retained output, changed-coordinate reacquisition and freshness. No target-track fusion. |
| Electrical-foundations subset | 3 | Local deterministic scorer runnable | Selected raw questions/images preserve source hashes; known-correct answers pass, known-wrong/malformed answers rejected. **Source license conflict noted.** |
| Requirements, turret plant, Kalman fusion, terminal guidance, missile aerodynamics, joint fault isolation | 0 runnable | Development-only in sibling WeaponSystemsBench | Sources reviewed; new task/harness and truth-based reference assets required. |

Run `python3 tools/local_eval.py --self-test` for the local circuit scorer.
Use `harbor run -p imports/primepcb/tasks/<id> -a oracle -e docker` to reproduce
copied PCB references with Harbor and Linux Docker. These are reference-answer
checks, not model results. The committed `.verification-status.json` ledger reports each task/target and
binds it to the current task fingerprint. Its successful sample counts are
**never** merged into a system score; edited inputs require fresh hardware runs.

## Third-party execution dependencies

NVIDIA Cocotb hardware design evaluation and PrimePCB routing/mechanical checks
run through Docker. EmbedGym's execution stack includes microcontroller
emulators, per-target compilers, analog circuit simulation, and timed hidden
assertions; its static raw-driver baselines do not prove aiming, tracking or
real weapon-system qualification. Circuit reasoning uses a local final-answer
comparator because the original multimodal benchmark did not publish its LLM
answer-extraction configuration to us.

Full task revision/license/modification history is retained beside each family.
