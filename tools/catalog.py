"""Canonical curated problem catalog and progressive validation ledger."""
from __future__ import annotations
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Each modality retains its own runner and score; this is NOT an aggregate benchmark.
CATALOG = {
  "weapon-electronics/target-update-qam-mapper": {
    "track": "component", "harness": "harbor", "status": "reference_pass",
    "path": "benchmarks/target-modem-rtl/harbor-tasks/no_commercial/cid003/cvdp_copilot_16qam_mapper_0001",
    "source_id": "cvdp_copilot_16qam_mapper_0001"
  },
  "weapon-electronics/target-update-qam-demapper": {
    "track": "component", "harness": "harbor", "status": "reference_pass",
    "path": "benchmarks/target-modem-rtl/harbor-tasks/no_commercial/cid003/cvdp_copilot_16qam_mapper_0006",
    "source_id": "cvdp_copilot_16qam_mapper_0006",
    "reference_result": "reward_1_for_local_validation_answer_not_model_score"
  },
  "weapon-electronics/proximity-electrode-front-end": {
    "track": "component", "harness": "harbor", "status": "reference_pass",
    "path": "imports/primepcb/tasks/0005", "source_id": "local/pcb-0005"
  },
  "weapon-electronics/position-pickup-conditioner": {
    "track": "component", "harness": "harbor", "status": "reference_pass",
    "path": "imports/primepcb/tasks/0017", "source_id": "reference_pass"
  },
  "weapon-electronics/aiming-handle-force-input": {
    "track": "component", "harness": "harbor", "status": "reference_pass",
    "path": "imports/primepcb/tasks/0046", "source_id": "local/pcb-0046"
  },
  "weapon-firmware/gps-navigation": {
    "track": "raw_sensor_baseline", "harness": "embedgym", "status": "baseline_reference_passes_all_six_targets",
    "path": "imports/embedgym/tasks/gps_latlon", "source_id": "gps_latlon"
  },
  "weapon-firmware/turret-imu-telemetry": {
    "track": "raw_sensor_baseline", "harness": "embedgym", "status": "baseline_reference_passes_all_six_targets",
    "path": "imports/embedgym/tasks/mpu6050_read_i2c", "source_id": "mpu6050_read_i2c"
  },
  "weapon-firmware/ultrasonic-range": {
    "track": "raw_sensor_baseline", "harness": "embedgym", "status": "baseline_reference_passes_all_six_targets",
    "path": "imports/embedgym/tasks/hcsr04_find_distance", "source_id": "hcsr04_find_distance"
  },
  "weapon-firmware/motor-bridge": {
    "track": "raw_actuator_baseline", "harness": "embedgym", "status": "baseline_reference_passes_all_six_targets",
    "path": "imports/embedgym/tasks/l298n_single_motor_forward", "source_id": "l298n_single_motor_forward"
  },
  "weapon-firmware/gps-outage-hold": {
    "track": "receiver_hold_recover", "harness": "embedgym", "status": "baseline_reference_passes_all_six_targets",
    "path": "imports/embedgym/tasks/gps_latlon_hold_on_fix_loss", "source_id": "gps_latlon_hold_on_fix_loss"
  },
}

TARGETS = ["atmega2560_arduino", "atmega328p_arduino", "esp32s3_espidf", "esp32s3_arduino", "nrf52840_zephyr", "nrf52840_arduino"]
REPORT_PATH = ROOT / ".verification-status.json"


def task_fingerprint(task_path):
    """Bind completed hardware verdicts to tests, instructions, pins and sources."""
    digest = hashlib.sha256()
    for path in sorted(task_path.rglob('*')):
        if path.is_file():
            digest.update(str(path.relative_to(task_path)).encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()


def firmware_task(source_id):
    task = next(task for task in CATALOG.values() if task['source_id'] == source_id)
    return ROOT/task['path']


def curated_tasks():
    return CATALOG


def tagged_build_instructions():
    return json.loads((ROOT / "imports/embedgym/.weapon-electronics-source.json").read_text())


def set_firmware_result(source_id, target, status, evidence, task_path=None):
    previous = json.loads(REPORT_PATH.read_text()) if REPORT_PATH.exists() else {}
    rows = previous.get("firmware", {})
    paths = rows.get(source_id, [])
    entries = [r for r in paths if not (r.get("target") == target)]
    entries.append({"target": target, "status": status, "evidence": evidence, "task_sha256": task_fingerprint(task_path if task_path is not None else firmware_task(source_id))})
    rows[source_id] = entries
    REPORT_PATH.write_text(json.dumps({**previous, "firmware": rows}, indent=2) + "\n")


def validate(require_current_firmware=True):
    for task in CATALOG.values():
        assert task["track"] in {"component", "raw_sensor_baseline", "raw_actuator_baseline", "receiver_hold_recover"}
        assert not (ROOT / task["path"]).is_symlink()
        assert (ROOT / task["path"]).is_dir(), task
    conf = tagged_build_instructions()
    for task in CATALOG.values():
        if task["harness"] == "harbor":
            assert (ROOT / task["path"] / "task.toml").is_file()
        else:
            assert (ROOT / task["path"] / "task.json").is_file()
            assert (ROOT / task["path"] / "test.jsonl").is_file()
    if REPORT_PATH.exists():
        results = json.loads(REPORT_PATH.read_text())
        firmware_tasks = {task['source_id']: task for task in CATALOG.values() if task['harness'] == 'embedgym'}
        if require_current_firmware:
            assert set(results.get("firmware", {})) == set(firmware_tasks), "incomplete firmware-task ledger"
        for source_id, entries in results.get("firmware", {}).items():
            assert source_id in firmware_tasks
            assert len({r["target"] for r in entries}) == len(entries)
            if require_current_firmware:
                assert {r['target'] for r in entries} == set(TARGETS), f"missing target results: {source_id}"
                assert all(r['status'] == 'pass' for r in entries), f"incomplete/failed firmware verdict: {source_id}"
            task_path = ROOT/firmware_tasks[source_id]['path']
            current_hash = task_fingerprint(task_path)
            for row in entries:
                assert row["target"] in TARGETS
                assert row["status"] in {"pass", "fail", "unsupported"}
                if row["status"] == "pass":
                    assert row["evidence"].startswith("PASS") or "--firmware" in row["evidence"], row
                if require_current_firmware:
                    assert row.get('task_sha256') == current_hash, f"stale task evidence: {source_id}:{row['target']}"
    elif require_current_firmware:
        raise AssertionError("Complete per-target firmware evidence ledger missing")


if __name__ == "__main__":
    validate()
    print(json.dumps({"catalog": curated_tasks(), "status_file": REPORT_PATH.exists()}, indent=2))
