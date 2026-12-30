# Firmware baselines import

Source: https://github.com/functions-lab/EmbedGym
Revision: `8776427cabc6249f7ca7e0b9968ae6467552d852`
Nested Velxio revision: `cdb2f7e882e6a2e1a455af806dd14adc22263aba`

The upstream AGPL-3.0 license, notices, CANARY files, reference sources and
complete runtime/dependency tree are retained under `imports/embedgym/`.
Velxio is vendored as ordinary files at its pinned commit, not a floating
submodule. `.weapon-electronics-source.json` records the official published
image tags for those exact input files; the modified `docker/image_tag.sh`
uses the pinned hash before falling back to unmodified upstream behavior.

Four raw tasks are cherry-picked: `gps_latlon`, `mpu6050_read_i2c`,
`hcsr04_find_distance`, `l298n_single_motor_forward`. All are unchanged except
for directory pruning. The prompts, tests and reference sources retain their
upstream IDs. These tasks are **sensor/actuator driver baselines**:
- GPS acquisition is not target fusion, guidance or shooter usefulness.
- Raw IMU scaling is not stabilization.
- Ultrasonic ranging is not closing-track filtering/time-to-go.
- Motor bridge activation is not observable aiming/gimbal control.

`gps_latlon_hold_on_fix_loss` is a bounded separate adaptation. After the
normal acquisition/fixture prelude, it must hold an accepted position through
reported fix loss and emit fresh changed coordinates after reacquisition. All
six gold sources now use an ever-accepted-position latch. This is receiver
hold/reacquisition—not arbitrary corrupted NMEA, Kalman filtering, target fusion
or system-level performance.

Upstream simulator/emulator binaries are required for execution. No baseline
has passed just because source compilation or JS dependency installation
succeeded. Each task/target must receive its own hardware-test PASS before it
is promoted in the runnable manifest.
