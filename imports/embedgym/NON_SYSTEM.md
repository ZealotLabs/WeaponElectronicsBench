# Scope warning: raw firmware baselines

These imported problems preserve EmbedGym's original sensor/peripheral tests.
They do **not** make sensor data useful to shooters. Raw default-scale IMU
conversion, GPS lat/lon, static ultrasonic distance, or L298N bridge activation
must not be called Kalman fusion, aiming/stabilization, terminal prediction,
aircraft control, system-level failure diagnosis or missile guidance. Aggregated
success here is not a system-level performance result.

Use [WeaponSystemsBench](https://github.com/ZealotLabs/WeaponSystemsBench)
for truth-driven target fusion, actual turret responses, terminal range-rate
estimate/time-to-go, parametric missile aerodynamics and joint fault isolation.
