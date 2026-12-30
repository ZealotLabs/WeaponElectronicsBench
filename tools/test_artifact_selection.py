"""Fail closed on toolchain-specific ESP/nRF/AVR firmware artifact selection."""
from pathlib import Path
import compile_firmware
from compile_firmware import ROOT, output_candidates

EXPECTED = {
    'esp32s3_arduino': 'code.ino.merged.bin',
    'esp32s3_espidf': 'compiled.bin',
    'nrf52840_arduino': 'code.ino.merged.elf',
    'nrf52840_zephyr': 'compiled.elf',
    'atmega2560_arduino': 'code.ino.hex',
    'atmega328p_arduino': 'code.ino.hex',
}
TASKS = [Path(ROOT/'imports/embedgym/tasks'/name) for name in [
    'gps_latlon', 'gps_latlon_hold_on_fix_loss', 'mpu6050_read_i2c',
    'hcsr04_find_distance', 'l298n_single_motor_forward',
]]

def test_toolchain_artifact_paths():
    for task in TASKS:
        for target, expected in EXPECTED.items():
            assert output_candidates(task, target).name == expected
    print('Exact firmware artifact paths pass for every task/toolchain; no wrong-extension substitutions.')


def test_compiled_reference_cache_invalidates_on_source_change(tmp_path, monkeypatch):
    monkeypatch.setattr(compile_firmware, 'ROOT', tmp_path)
    task = tmp_path/'imports/embedgym/tasks/gps_latlon'
    source = task/'atmega2560_arduino/code/code.ino'
    source.parent.mkdir(parents=True)
    source.write_text('original')
    fingerprint = compile_firmware.source_fingerprint(task, 'atmega2560_arduino')
    cache = compile_firmware.output_candidates(task, 'atmega2560_arduino')
    cache.parent.mkdir(parents=True)
    cache.write_bytes(b'compiled reference')
    assert compile_firmware.binary_path(task, 'atmega2560_arduino') is None
    compile_firmware.record_source_fingerprint(task, 'atmega2560_arduino')
    assert compile_firmware.binary_path(task, 'atmega2560_arduino') == cache
    source.write_text('edited input must recompile')
    assert compile_firmware.binary_path(task, 'atmega2560_arduino') is None
    assert fingerprint != compile_firmware.source_fingerprint(task, 'atmega2560_arduino')
